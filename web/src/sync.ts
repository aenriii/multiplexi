// Sync client: websocket to the party's Durable Object, relay clock offset,
// and a follower that keeps a <video> on the relay's playback state.
// The relay is the only source of truth; UI actions only send `cmd`.

export type State = {
  seq: number;
  iid: string | null;
  playing: boolean;
  pos: number;
  at: number;
  countdown_until?: number;
  waiting: boolean;
};
export type QueueItem = { iid: string; meta: string; duration_s: number };
export type Buf = { iid: string; buffered_to: number; complete: boolean };
export type Viewer = { name: string; ok: boolean };
export type Nack = { seq: number; reason: "unbuffered" | "stale" | "bad_item"; max?: number };
export type Op = "play" | "pause" | "seek" | "next" | "prev";

export type SyncEvents = {
  state?: (s: State) => void;
  queue?: (items: QueueItem[]) => void;
  buf?: (b: Buf) => void;
  roster?: (viewers: Viewer[]) => void;
  nack?: (n: Nack) => void;
  ended?: () => void;
  connection?: (up: boolean) => void;
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export class SyncClient {
  state: State | null = null;
  queue: QueueItem[] = [];
  bufs = new Map<string, Buf>();
  /** relay clock minus local clock, ms */
  offset = 0;
  private samples: number[] = [];
  private ws: WebSocket | null = null;
  private backoff = 500;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private lastReady: { iid: string; ok: boolean } | null = null;
  /** Identifies this page load; on reconnect the relay drops our old socket if it never closed. */
  private sid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  private watchingVisibility = false;

  constructor(
    private url: string,
    private name: string,
    private on: SyncEvents = {},
  ) {}

  /** Relay time now, ms. */
  now(): number {
    return Date.now() + this.offset;
  }

  /** Where playback should be right now, in media seconds. */
  target(s = this.state): number {
    if (!s) return 0;
    return s.playing ? s.pos + (this.now() - s.at) / 1000 : s.pos;
  }

  connect(): void {
    this.closed = false;
    if (!this.watchingVisibility && typeof document !== "undefined") {
      this.watchingVisibility = true;
      // A phone waking up: reconnect at once instead of waiting out the backoff,
      // or ping so the relay knows we're still here.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" || this.closed) return;
        if (this.ws?.readyState === WebSocket.OPEN) this.ping();
        else if (this.ws?.readyState !== WebSocket.CONNECTING) {
          this.backoff = 500;
          this.connect();
        }
      });
    }
    const ws = (this.ws = new WebSocket(this.url));
    ws.onopen = () => {
      this.backoff = 500;
      this.send({ type: "hello", name: this.name, sid: this.sid });
      this.samples = [];
      for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 200);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.ping(), 30_000);
      this.on.connection?.(true);
    };
    ws.onmessage = (e) => this.handle(JSON.parse(e.data));
    ws.onclose = (e) => {
      if (ws !== this.ws) return; // an older socket finishing its close
      clearInterval(this.pingTimer);
      this.on.connection?.(false);
      // 1000: ended or closed by us; 4429: flooding; 4001: replaced by a newer socket of this page.
      if (this.closed || e.code === 1000 || e.code === 4429 || e.code === 4001) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 10_000);
    };
  }

  close(): void {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.ws?.close(1000);
  }

  cmd(op: Op, extra: { pos?: number; iid?: string } = {}): void {
    this.send({ type: "cmd", seq: this.state?.seq ?? 0, op, ...extra });
  }

  /** Reports readiness; only sends when ok flips or the item changes. */
  ready(iid: string, ok: boolean, buffered_to: number): void {
    if (this.lastReady?.iid === iid && this.lastReady.ok === ok) return;
    this.lastReady = { iid, ok };
    this.send({ type: "ready", iid, ok, buffered_to });
  }

  private ping(): void {
    this.send({ type: "ping", t0: Date.now() });
  }

  private send(m: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private handle(m: any): void {
    switch (m.type) {
      case "pong": {
        const t1 = Date.now();
        this.samples.push(m.ts - (m.t0 + (t1 - m.t0) / 2));
        this.samples = this.samples.slice(-5);
        this.offset = median(this.samples);
        break;
      }
      case "welcome":
        this.lastReady = null; // the relay forgot us; report afresh
        this.queue = m.queue;
        this.bufs = new Map(m.buf.map((b: Buf) => [b.iid, b]));
        this.on.queue?.(this.queue);
        for (const b of m.buf) this.on.buf?.(b);
        this.setState(m.state);
        break;
      case "state":
        this.setState(m);
        break;
      case "queue":
        this.queue = m.items;
        this.on.queue?.(this.queue);
        break;
      case "buf":
        this.bufs.set(m.iid, m);
        this.on.buf?.(m);
        break;
      case "roster":
        this.on.roster?.(m.viewers);
        break;
      case "nack":
        this.on.nack?.(m);
        break;
      case "ended":
        this.closed = true;
        this.on.ended?.();
        break;
    }
  }

  private setState(s: State): void {
    this.state = s;
    this.on.state?.(s);
  }
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Seconds buffered ahead of the playhead. */
export function bufferedAhead(video: HTMLVideoElement): number {
  const t = video.currentTime;
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= t + 0.1 && video.buffered.end(i) > t) return video.buffered.end(i) - t;
  }
  return 0;
}

/**
 * Keeps a <video> on the relay's state: follows play/pause/seek, corrects
 * drift every 500 ms, and reports readiness with 2 s / 6 s hysteresis.
 * `load(iid)` must attach that item's stream to the video.
 */
export class Follower {
  private timer: ReturnType<typeof setInterval>;
  private loaded: string | null = null;
  private ok = false;
  drift = 0;

  constructor(
    private video: HTMLVideoElement,
    private sync: SyncClient,
    private load: (iid: string) => void,
  ) {
    this.timer = setInterval(() => this.tick(), 500);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Call on every relay state. */
  apply(s: State): void {
    if (s.iid && s.iid !== this.loaded) {
      this.loaded = s.iid;
      this.ok = false;
      this.load(s.iid);
      this.sync.ready(s.iid, false, 0);
    }
    const target = this.sync.target(s);
    if (s.playing) {
      if (Math.abs(this.video.currentTime - target) > 1) this.video.currentTime = target;
      this.video.play().catch(() => {});
    } else {
      this.video.pause();
      this.video.playbackRate = 1;
      if (Math.abs(this.video.currentTime - target) > 0.05) this.video.currentTime = target;
    }
  }

  private tick(): void {
    const s = this.sync.state;
    if (!s?.iid || s.iid !== this.loaded) return;
    this.reportReady(s.iid);
    if (!s.playing) return;
    const drift = (this.drift = this.video.currentTime - this.sync.target(s));
    if (Math.abs(drift) > 1) {
      this.video.currentTime = this.sync.target(s);
      this.video.playbackRate = 1;
    } else if (Math.abs(drift) >= 0.15) {
      this.video.playbackRate = 1 - clamp(drift, -0.05, 0.05);
    } else {
      this.video.playbackRate = 1;
    }
    if (this.video.paused) this.video.play().catch(() => {});
  }

  private reportReady(iid: string): void {
    const ahead = bufferedAhead(this.video);
    const duration = this.sync.queue.find((i) => i.iid === iid)?.duration_s ?? Infinity;
    // Near the end there can never be 6 s ahead; having the rest buffered is enough.
    const toEnd = duration - this.video.currentTime;
    const hasRest = ahead >= toEnd - 0.5;
    if (this.ok && ahead < 2 && !hasRest) this.ok = false;
    else if (!this.ok && (ahead > 6 || hasRest)) this.ok = true;
    const end = this.video.buffered.length ? this.video.buffered.end(this.video.buffered.length - 1) : 0;
    this.sync.ready(iid, this.ok, end);
  }
}
