// Queue metadata: decrypts each item's `meta` blob and groups the queue.

import { openBlobText } from "./crypto";
import type { QueueItem } from "./sync";

export type Meta = { title: string; group: string; label: string; subs?: string[] };
export type Entry = QueueItem & { info: Meta };
export type Group = { group: string; entries: Entry[] };

const unreadable = (iid: string): Meta => ({ title: iid, group: "", label: "(unreadable)" });

export async function decryptQueue(metaKey: CryptoKey, items: QueueItem[], cache = new Map<string, Meta>()): Promise<Entry[]> {
  return Promise.all(
    items.map(async (it) => {
      let info = cache.get(it.meta);
      if (!info) {
        try {
          const m = JSON.parse(await openBlobText(metaKey, it.meta));
          info = {
            title: String(m.title ?? ""),
            group: String(m.group ?? ""),
            label: String(m.label ?? m.title ?? ""),
            ...(Array.isArray(m.subs) ? { subs: m.subs.filter((s: unknown) => typeof s === "string" && /^[a-z]{2,3}$/.test(s)) } : {}),
          };
        } catch {
          info = unreadable(it.iid);
        }
        cache.set(it.meta, info);
      }
      return { ...it, info };
    }),
  );
}

/** Consecutive items with the same group share a heading; play order is kept. */
export function groupQueue(entries: Entry[]): Group[] {
  const out: Group[] = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    if (last && last.group === e.info.group) last.entries.push(e);
    else out.push({ group: e.info.group, entries: [e] });
  }
  return out;
}

/** Furthest position a seek may target: everything if complete, else 8 s short of the upload. */
export function maxSeek(buf: { buffered_to: number; complete: boolean } | undefined, duration: number): number {
  if (!buf) return 0;
  return buf.complete ? duration : Math.max(0, Math.min(duration, buf.buffered_to - 8));
}

export function fmtTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const t = Math.floor(s);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
