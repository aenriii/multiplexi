// Attaches one queue item at a time to the <video>: hls.js with the partykey
// loader, retries while the item's upload hasn't started, and decrypted
// subtitle tracks from sub_{lang}.vtt.enc.

import Hls from "hls.js/light";
import { deriveItemKey, openBlob, type Bytes } from "./crypto";
import { partyHlsConfig } from "./keyloader";
import { positionCues } from "./subs";

const RETRY_MS = 3000;

export function mediaSupported(): boolean {
  return Hls.isSupported();
}

export class Player {
  private hls: Hls | null = null;
  private iid: string | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private keys = new Map<string, Promise<Bytes>>();
  private trackUrls: string[] = [];
  /** Set when the current item's playlist could not load yet. */
  failed = false;
  /** Subtitle language to show; applied to tracks as they arrive. */
  private subLang: string | null = null;
  /** Subtitle height override (percent above the bottom), or null for the cues' own positions. */
  private lift: number | null = null;

  constructor(
    private video: HTMLVideoElement,
    private pid: string,
    private k: Bytes,
    private onError: (msg: string | null) => void = () => {},
  ) {
    // Required for ManagedMediaSource (Safari) when there is no AirPlay fallback source.
    video.disableRemotePlayback = true;
  }

  private key(iid: string): Promise<Bytes> {
    let p = this.keys.get(iid);
    if (!p) this.keys.set(iid, (p = deriveItemKey(this.k, this.pid, iid)));
    return p;
  }

  private url(iid: string, file: string): string {
    return `/v1/p/${this.pid}/i/${iid}/${file}`;
  }

  load(iid: string): void {
    this.iid = iid;
    // Drop the previous item's tracks even if this one has no subtitles of its own.
    this.clearSubtitles();
    this.attach(iid);
  }

  /** Call when the relay reports new buffer for an item; reloads one that failed to start. */
  bufferChanged(iid: string): void {
    if (iid === this.iid && this.failed) this.attach(iid);
  }

  private attach(iid: string): void {
    clearTimeout(this.retry);
    this.hls?.destroy();
    this.failed = false;
    const hls = (this.hls = new Hls(partyHlsConfig((i) => this.key(i))));
    hls.on(Hls.Events.MANIFEST_PARSED, () => this.onError(null));
    hls.on(Hls.Events.ERROR, (_e, d) => {
      if (!d.fatal || hls !== this.hls) return;
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
        return;
      }
      // Most likely the upload hasn't produced a playlist yet: try again shortly.
      this.failed = true;
      this.onError(d.type === Hls.ErrorTypes.NETWORK_ERROR ? "waiting for upload" : `playback error: ${d.details}`);
      hls.destroy();
      this.hls = null;
      this.retry = setTimeout(() => this.iid === iid && this.attach(iid), RETRY_MS);
    });
    hls.loadSource(this.url(iid, "index.m3u8"));
    hls.attachMedia(this.video);
  }

  /** Adds this item's decrypted subtitle tracks; `load` has already cleared the previous item's. */
  async setSubtitles(iid: string, langs: string[], metaKey: CryptoKey, attempt = 0): Promise<void> {
    for (const lang of langs) {
      if (this.iid !== iid) return;
      if ([...this.video.querySelectorAll("track")].some((t) => t.srclang === lang)) continue;
      try {
        const res = await fetch(this.url(iid, `sub_${lang}.vtt.enc`));
        if (!res.ok) throw new Error(String(res.status));
        const vtt = await openBlob(metaKey, (await res.text()).trim());
        if (this.iid !== iid) return;
        const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
        this.trackUrls.push(url);
        const track = document.createElement("track");
        Object.assign(track, { kind: "subtitles", srclang: lang, label: lang, src: url });
        track.addEventListener("load", () => positionCues(track.track.cues as Iterable<VTTCue> | null, this.lift));
        this.video.appendChild(track);
        this.showSubtitles(this.subLang);
      } catch {
        // Not uploaded yet (or unreadable): try a few more times.
        if (attempt < 5) setTimeout(() => this.setSubtitles(iid, langs, metaKey, attempt + 1), RETRY_MS * (attempt + 1));
      }
    }
  }

  /** Shows one subtitle language, or none. */
  showSubtitles(lang: string | null): void {
    this.subLang = lang;
    for (const t of this.video.textTracks) t.mode = t.language === lang ? "showing" : "disabled";
  }

  /** Raises subtitles to `lift` percent above the bottom, or restores their own positions. */
  setSubtitleLift(lift: number | null): void {
    this.lift = lift;
    for (const t of this.video.textTracks) positionCues(t.cues as Iterable<VTTCue> | null, lift);
  }

  private clearSubtitles(): void {
    for (const t of this.video.querySelectorAll("track")) t.remove();
    for (const u of this.trackUrls) URL.revokeObjectURL(u);
    this.trackUrls = [];
  }

  destroy(): void {
    clearTimeout(this.retry);
    this.hls?.destroy();
    this.hls = null;
    this.iid = null;
    this.clearSubtitles();
  }
}
