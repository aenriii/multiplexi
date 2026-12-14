// One Durable Object per party (idFromName(pid)), SQLite-backed. Holds party
// config, the queue, per-item buffer state, per-object sizes for the
// max_bytes budget, and playback state; it is the single source of truth for
// sync. Uses the WebSocket Hibernation API and a single alarm, never timers.

import { DurableObject } from "cloudflare:workers";

export type QueueItem = { iid: string; meta: string; duration_s: number };
export type PartyConfig = { pid: string; ends_at: number; autoadvance: boolean; max_bytes: number };
export type ItemStatus = { iid: string; buffered_to: number; complete: boolean; bytes: number };
export type PartyStatus = {
  bytes_used: number;
  max_bytes: number;
  ends_at: number;
  autoadvance: boolean;
  current_iid: string | null;
  items: ItemStatus[];
};

/** Playback state. `pos` is media time at relay time `at` (ms). */
export type Playback = {
  seq: number;
  iid: string | null;
  playing: boolean;
  pos: number;
  at: number;
  countdown_until: number | null;
  /** Wants to play but is held by the ready gate or an unbuffered item. */
  waiting: boolean;
};

/**
 * Per-socket state, kept in the socket attachment so it survives hibernation.
 * `sid` identifies one page load (reconnects reuse it); `seen` is when the
 * socket last sent anything; `gone` marks sockets the relay has dropped but
 * that Cloudflare may still list until their connection is torn down.
 */
type Viewer = { name: string | null; joined: number; iid: string | null; ok: boolean; sid: string | null; seen: number; gone?: boolean };
type Buf = { buffered_to: number; complete: boolean };
type Nack = "unbuffered" | "stale" | "bad_item";

export const PLAY_MIN_BUFFER_S = 30;
export const SEEK_MARGIN_S = 8;
export const COUNTDOWN_MS = 5000;
const MAX_VIEWERS = 32;
// Clients ping every 30 s; background tabs may stretch that to 60 s. A socket
// silent for longer is a phone that slept or a network that vanished without
// a close frame, and is dropped so it can't linger in the roster or hold the ready gate.
export const STALE_MS = 100_000;
const SEEN_WRITE_MS = 15_000;
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_NAME = 32;
const MAX_MESSAGE = 4096;
const RATE_PER_S = 10;
const RATE_CLOSE_STRIKES = 3; // consecutive over-limit seconds before closing
const END_TOLERANCE_S = 0.05;

const send = (ws: WebSocket, msg: object) => {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // socket already closing
  }
};

export class Party extends DurableObject<Env> {
  private sql: SqlStorage;
  // In memory only: a socket flooding messages keeps the object awake anyway.
  private rate = new WeakMap<WebSocket, { window: number; count: number; strikes: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        pid TEXT NOT NULL, ends_at INTEGER NOT NULL, autoadvance INTEGER NOT NULL, max_bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue (pos INTEGER PRIMARY KEY, iid TEXT NOT NULL UNIQUE, meta TEXT NOT NULL, duration_s REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS items (iid TEXT PRIMARY KEY, buffered_to REAL NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, iid TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS playback (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        seq INTEGER NOT NULL, iid TEXT, playing INTEGER NOT NULL, pos REAL NOT NULL, at INTEGER NOT NULL,
        countdown_until INTEGER, waiting INTEGER NOT NULL
      );
    `);
  }

  // --- storage helpers -------------------------------------------------------

  private config(): PartyConfig | null {
    const row = this.sql.exec("SELECT pid, ends_at, autoadvance, max_bytes FROM config").toArray()[0];
    if (!row) return null;
    return { pid: row.pid as string, ends_at: row.ends_at as number, autoadvance: !!row.autoadvance, max_bytes: row.max_bytes as number };
  }

  private bytesUsed(): number {
    return (this.sql.exec("SELECT COALESCE(SUM(size), 0) AS n FROM objects").one().n as number) ?? 0;
  }

  private queue(): QueueItem[] {
    return this.sql
      .exec("SELECT iid, meta, duration_s FROM queue ORDER BY pos")
      .toArray()
      .map((r) => ({ iid: r.iid as string, meta: r.meta as string, duration_s: r.duration_s as number }));
  }

  private buf(iid: string | null): Buf {
    const r = iid ? this.sql.exec("SELECT buffered_to, complete FROM items WHERE iid = ?", iid).toArray()[0] : undefined;
    return { buffered_to: (r?.buffered_to as number) ?? 0, complete: !!r?.complete };
  }

  private bufs(): ({ iid: string } & Buf)[] {
    return this.sql
      .exec("SELECT i.iid, i.buffered_to, i.complete FROM items i JOIN queue q ON q.iid = i.iid ORDER BY q.pos")
      .toArray()
      .map((r) => ({ iid: r.iid as string, buffered_to: r.buffered_to as number, complete: !!r.complete }));
  }

  private playback(): Playback {
    const r = this.sql.exec("SELECT * FROM playback").toArray()[0];
    if (!r) return { seq: 0, iid: null, playing: false, pos: 0, at: Date.now(), countdown_until: null, waiting: false };
    return {
      seq: r.seq as number,
      iid: r.iid as string | null,
      playing: !!r.playing,
      pos: r.pos as number,
      at: r.at as number,
      countdown_until: r.countdown_until as number | null,
      waiting: !!r.waiting,
    };
  }

  private savePlayback(pb: Playback): void {
    this.sql.exec(
      `INSERT INTO playback (id, seq, iid, playing, pos, at, countdown_until, waiting) VALUES (0, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, iid = excluded.iid, playing = excluded.playing, pos = excluded.pos,
         at = excluded.at, countdown_until = excluded.countdown_until, waiting = excluded.waiting`,
      pb.seq, pb.iid, pb.playing ? 1 : 0, pb.pos, pb.at, pb.countdown_until, pb.waiting ? 1 : 0,
    );
  }

  // --- playback rules ----------------------------------------------------------

  private duration(iid: string | null): number {
    if (!iid) return 0;
    return (this.sql.exec("SELECT duration_s FROM queue WHERE iid = ?", iid).toArray()[0]?.duration_s as number) ?? 0;
  }

  private posAt(pb: Playback, now: number): number {
    if (!pb.playing) return pb.pos;
    return Math.min(this.duration(pb.iid), pb.pos + (now - pb.at) / 1000);
  }

  private playable(iid: string | null): boolean {
    const b = this.buf(iid);
    return b.complete || b.buffered_to >= PLAY_MIN_BUFFER_S;
  }

  private viewers(except?: WebSocket): { ws: WebSocket; v: Viewer }[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== except)
      .map((ws) => ({ ws, v: ws.deserializeAttachment() as Viewer }))
      .filter(({ v }) => v?.name && !v.gone)
      .sort((a, b) => a.v.joined - b.v.joined);
  }

  /** A viewer counts as ready unless it has reported ok: false for the current item. */
  private ready(v: Viewer, iid: string | null): boolean {
    return v.iid !== iid || v.ok;
  }

  private allReady(iid: string | null, except?: WebSocket): boolean {
    return this.viewers(except).every(({ v }) => this.ready(v, iid));
  }

  /** Applies the ready gate and buffer rule: start a waiting party, or hold a playing one. */
  private reconcile(pb: Playback, now: number, except?: WebSocket): boolean {
    if (pb.countdown_until !== null) return false;
    if (pb.waiting && this.playable(pb.iid) && this.allReady(pb.iid, except)) {
      Object.assign(pb, { playing: true, waiting: false, at: now });
      return true;
    }
    if (pb.playing && !this.allReady(pb.iid, except)) {
      Object.assign(pb, { pos: this.posAt(pb, now), playing: false, waiting: true, at: now });
      return true;
    }
    return false;
  }

  /** Switches to another item, paused at 0, evicting items two or more behind it. */
  private async moveTo(pb: Playback, iid: string | null, now: number): Promise<void> {
    Object.assign(pb, { iid, pos: 0, playing: false, waiting: false, countdown_until: null, at: now });
    const c = this.config();
    const q = this.queue();
    const idx = q.findIndex((i) => i.iid === iid);
    if (!c || idx < 2) return;
    for (const item of q.slice(0, idx - 1)) {
      if (this.sql.exec("SELECT 1 FROM objects WHERE iid = ? LIMIT 1", item.iid).toArray().length) {
        await this.deleteItem(c.pid, item.iid);
      }
    }
  }

  private stateMsg(pb: Playback) {
    const { seq, iid, playing, pos, at, countdown_until, waiting } = pb;
    return { type: "state", seq, iid, playing, pos, at, ...(countdown_until !== null ? { countdown_until } : {}), waiting };
  }

  private broadcast(msg: object, except?: WebSocket): void {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(data);
      } catch {
        // closing
      }
    }
  }

  private broadcastRoster(except?: WebSocket): void {
    const iid = this.playback().iid;
    this.broadcast({ type: "roster", viewers: this.viewers(except).map(({ v }) => ({ name: v.name, ok: this.ready(v, iid) })) }, except);
  }

  /** Persists, broadcasts and re-arms the alarm after any playback change. */
  private async commit(pb: Playback): Promise<void> {
    this.savePlayback(pb);
    this.broadcast(this.stateMsg(pb));
    await this.scheduleAlarm(pb);
  }

  /** One alarm: the earliest of countdown end, current item's expected end, and party expiry. */
  private async scheduleAlarm(pb = this.playback()): Promise<void> {
    const c = this.config();
    if (!c) return;
    const times = [c.ends_at];
    if (pb.countdown_until !== null) times.push(pb.countdown_until);
    if (pb.playing) times.push(pb.at + Math.max(0, this.duration(pb.iid) - pb.pos) * 1000);
    const t = Math.min(...times);
    if ((await this.ctx.storage.getAlarm()) !== t) await this.ctx.storage.setAlarm(t);
  }

  // --- host RPC (called by the Worker) -------------------------------------------

  async configure(c: PartyConfig): Promise<PartyStatus> {
    this.sql.exec(
      `INSERT INTO config (id, pid, ends_at, autoadvance, max_bytes) VALUES (0, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET ends_at = excluded.ends_at, autoadvance = excluded.autoadvance, max_bytes = excluded.max_bytes`,
      c.pid, c.ends_at, c.autoadvance ? 1 : 0, c.max_bytes,
    );
    await this.scheduleAlarm();
    return (await this.status())!;
  }

  async status(): Promise<PartyStatus | null> {
    const c = this.config();
    if (!c) return null;
    const items = this.sql
      .exec(
        `SELECT q.iid, COALESCE(i.buffered_to, 0) AS buffered_to, COALESCE(i.complete, 0) AS complete,
                COALESCE((SELECT SUM(size) FROM objects o WHERE o.iid = q.iid), 0) AS bytes
         FROM queue q LEFT JOIN items i ON i.iid = q.iid ORDER BY q.pos`,
      )
      .toArray()
      .map((r) => ({ iid: r.iid as string, buffered_to: r.buffered_to as number, complete: !!r.complete, bytes: r.bytes as number }));
    return {
      bytes_used: this.bytesUsed(),
      max_bytes: c.max_bytes,
      ends_at: c.ends_at,
      autoadvance: c.autoadvance,
      current_iid: this.playback().iid,
      items,
    };
  }

  async setQueue(items: QueueItem[]): Promise<"ok" | "no_party"> {
    const c = this.config();
    if (!c) return "no_party";
    const before = this.queue();
    const keep = new Set(items.map((i) => i.iid));
    this.sql.exec("DELETE FROM queue");
    items.forEach((it, pos) => this.sql.exec("INSERT INTO queue (pos, iid, meta, duration_s) VALUES (?, ?, ?, ?)", pos, it.iid, it.meta, it.duration_s));
    // Removed items free their space straight away.
    for (const { iid } of before) if (!keep.has(iid)) await this.deleteItem(c.pid, iid);

    this.broadcast({ type: "queue", items });
    const pb = this.playback();
    const now = Date.now();
    if (pb.iid === null || !keep.has(pb.iid)) {
      // Current item gone (or none yet): take whatever now sits at its old position.
      const oldIdx = Math.max(0, before.findIndex((i) => i.iid === pb.iid));
      const next = items[Math.min(oldIdx, items.length - 1)]?.iid ?? null;
      if (next !== pb.iid) {
        if (pb.iid !== null) pb.seq++;
        await this.moveTo(pb, next, now);
        await this.commit(pb);
      }
    } else {
      await this.scheduleAlarm(pb); // duration may have changed
    }
    return "ok";
  }

  /** Accounts for an upload before it is written; replacing an object only counts the difference. */
  async reserve(iid: string, key: string, size: number): Promise<"ok" | "no_party" | "no_item" | "full"> {
    const c = this.config();
    if (!c) return "no_party";
    if (!this.sql.exec("SELECT 1 FROM queue WHERE iid = ?", iid).toArray().length) return "no_item";
    const existing = (this.sql.exec("SELECT size FROM objects WHERE key = ?", key).toArray()[0]?.size as number) ?? 0;
    if (this.bytesUsed() - existing + size > c.max_bytes) return "full";
    this.sql.exec(
      "INSERT INTO objects (key, iid, size) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET size = excluded.size",
      key, iid, size,
    );
    return "ok";
  }

  /** Undoes a reservation whose R2 write failed. */
  async release(key: string): Promise<void> {
    this.sql.exec("DELETE FROM objects WHERE key = ?", key);
  }

  async reportPlaylist(iid: string, buffered_to: number, complete: boolean): Promise<void> {
    this.sql.exec(
      `INSERT INTO items (iid, buffered_to, complete) VALUES (?, ?, ?)
       ON CONFLICT (iid) DO UPDATE SET buffered_to = excluded.buffered_to, complete = excluded.complete`,
      iid, buffered_to, complete ? 1 : 0,
    );
    this.broadcast({ type: "buf", iid, buffered_to, complete });
    const pb = this.playback();
    if (pb.iid === iid && this.reconcile(pb, Date.now())) await this.commit(pb);
  }

  /** Ends the party: tells viewers, closes sockets, deletes every object under {pid}/ and all state. */
  async end(): Promise<void> {
    const c = this.config();
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, { type: "ended" });
      try {
        ws.close(1000, "party ended");
      } catch {
        // already closed
      }
    }
    if (c) await this.deletePrefix(`${c.pid}/`);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // This instance may keep running after the wipe; recreate empty tables.
    this.migrate();
  }

  async alarm(): Promise<void> {
    const c = this.config();
    if (!c) return;
    const now = Date.now();
    if (now >= c.ends_at) return this.end();

    const pb = this.playback();
    let changed = false;
    if (pb.countdown_until !== null && now >= pb.countdown_until) {
      // Countdown over: play if buffered and everyone is ready, else wait until both hold.
      Object.assign(pb, { countdown_until: null, waiting: true, at: now });
      this.reconcile(pb, now);
      changed = true;
    } else if (pb.playing && this.posAt(pb, now) >= this.duration(pb.iid) - END_TOLERANCE_S) {
      const q = this.queue();
      const next = q[q.findIndex((i) => i.iid === pb.iid) + 1];
      if (c.autoadvance && next) {
        pb.seq++;
        await this.moveTo(pb, next.iid, now);
        pb.countdown_until = now + COUNTDOWN_MS;
      } else {
        Object.assign(pb, { playing: false, waiting: false, pos: this.duration(pb.iid), at: now });
      }
      changed = true;
    }
    if (changed) await this.commit(pb);
    else await this.scheduleAlarm(pb);
  }

  // --- websockets ----------------------------------------------------------------

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    if (!this.config()) return new Response("no such party", { status: 404 });
    this.reap(Date.now());
    const live = this.ctx.getWebSockets().filter((ws) => !(ws.deserializeAttachment() as Viewer)?.gone).length;
    if (live >= MAX_VIEWERS) return new Response("party full", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ name: null, joined: 0, iid: null, ok: true, sid: null, seen: Date.now() } satisfies Viewer);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Marks a socket gone and closes it. Cloudflare may list it a while longer; everything here ignores it. */
  private drop(ws: WebSocket, code: number, reason: string): void {
    const v = ws.deserializeAttachment() as Viewer;
    ws.serializeAttachment({ ...v, gone: true });
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  /** Drops sockets that have been silent past STALE_MS. Returns true if any viewer left. */
  private reap(now: number): boolean {
    let left = false;
    for (const ws of this.ctx.getWebSockets()) {
      const v = ws.deserializeAttachment() as Viewer;
      if (!v || v.gone || now - (v.seen ?? now) <= STALE_MS) continue;
      this.drop(ws, 4408, "timed out");
      left ||= !!v.name;
    }
    return left;
  }

  /** Roster and ready gate after viewers left without a close frame. */
  private async afterLeave(): Promise<void> {
    this.broadcastRoster();
    const pb = this.playback();
    if (this.reconcile(pb, Date.now())) await this.commit(pb);
  }

  /** True if this message is over the per-socket rate limit (and closes floods). */
  private limited(ws: WebSocket): boolean {
    const now = Math.floor(Date.now() / 1000);
    const r = this.rate.get(ws) ?? { window: now, count: 0, strikes: 0 };
    if (r.window !== now) {
      r.strikes = r.count > RATE_PER_S && r.window === now - 1 ? r.strikes + 1 : 0;
      r.window = now;
      r.count = 0;
    }
    r.count++;
    this.rate.set(ws, r);
    if (r.count <= RATE_PER_S) return false;
    if (r.strikes + 1 >= RATE_CLOSE_STRIKES || r.count > RATE_PER_S * RATE_CLOSE_STRIKES) {
      try {
        ws.close(4429, "too many messages");
      } catch {
        // closing
      }
    }
    return true;
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (this.limited(ws) || typeof raw !== "string" || raw.length > MAX_MESSAGE) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    let viewer = ws.deserializeAttachment() as Viewer;
    if (viewer.gone) return;
    const now = Date.now();
    if (now - (viewer.seen ?? 0) > SEEN_WRITE_MS) { // also stamps sockets from before `seen` existed
      viewer = { ...viewer, seen: now };
      ws.serializeAttachment(viewer);
    }
    // Any message is a chance to sweep out sockets that went silent.
    if (this.reap(now)) await this.afterLeave();

    switch (msg.type) {
      case "ping":
        if (typeof msg.t0 === "number") send(ws, { type: "pong", t0: msg.t0, ts: Date.now() });
        return;
      case "hello": {
        const name = typeof msg.name === "string" ? msg.name.trim().slice(0, MAX_NAME) : "";
        const first = !viewer.name;
        const sid = typeof msg.sid === "string" && SID_RE.test(msg.sid) ? msg.sid : null;
        let joined = viewer.joined || now;
        let replaced = false;
        if (sid) {
          // A reconnect from the same page: its old socket may never have sent a close frame.
          for (const other of this.ctx.getWebSockets()) {
            const o = other.deserializeAttachment() as Viewer;
            if (other === ws || o?.gone || o?.sid !== sid) continue;
            if (o.joined) joined = Math.min(joined, o.joined); // keep its place in the roster
            this.drop(other, 4001, "replaced by a newer connection");
            replaced = true;
          }
        }
        ws.serializeAttachment({ ...viewer, name: name || "viewer", joined, sid });
        if (first) {
          send(ws, { type: "welcome", state: this.stateMsg(this.playback()), queue: this.queue(), buf: this.bufs() });
        }
        if (replaced) await this.afterLeave();
        else this.broadcastRoster();
        return;
      }
    }
    if (!viewer.name) return; // everything else needs hello first

    switch (msg.type) {
      case "ready": {
        if (typeof msg.iid !== "string" || typeof msg.ok !== "boolean") return;
        if (viewer.iid === msg.iid && viewer.ok === msg.ok) return;
        ws.serializeAttachment({ ...viewer, iid: msg.iid, ok: msg.ok });
        this.broadcastRoster();
        const pb = this.playback();
        if (this.reconcile(pb, Date.now())) await this.commit(pb);
        return;
      }
      case "cmd": {
        const nack = await this.command(msg);
        if (nack) send(ws, { type: "nack", seq: msg.seq, ...nack });
        return;
      }
    }
  }

  /** Applies one cmd; returns a nack, or null once the new state has been broadcast. */
  private async command(msg: any): Promise<{ reason: Nack; max?: number } | null> {
    const pb = this.playback();
    const now = Date.now();
    if (!Number.isInteger(msg.seq) || msg.seq < pb.seq) return { reason: "stale" };
    if (msg.iid !== undefined && msg.iid !== pb.iid) return { reason: "bad_item" };
    if (pb.iid === null) return { reason: "bad_item" };
    const b = this.buf(pb.iid);
    const max = Math.max(0, b.buffered_to - SEEK_MARGIN_S);

    switch (msg.op) {
      case "play":
        if (!this.playable(pb.iid)) return { reason: "unbuffered", max };
        Object.assign(pb, { pos: this.posAt(pb, now), playing: false, waiting: true, countdown_until: null, at: now });
        this.reconcile(pb, now);
        break;
      case "pause":
        Object.assign(pb, { pos: this.posAt(pb, now), playing: false, waiting: false, countdown_until: null, at: now });
        break;
      case "seek": {
        const pos = msg.pos;
        if (typeof pos !== "number" || !(pos >= 0) || pos > this.duration(pb.iid)) return { reason: "bad_item" };
        if (!b.complete && pos > b.buffered_to - SEEK_MARGIN_S) return { reason: "unbuffered", max };
        Object.assign(pb, { pos, at: now, countdown_until: null });
        break;
      }
      case "next":
      case "prev": {
        const q = this.queue();
        const target = q[q.findIndex((i) => i.iid === pb.iid) + (msg.op === "next" ? 1 : -1)];
        if (!target) return { reason: "bad_item" };
        await this.moveTo(pb, target.iid, now);
        break;
      }
      default:
        return { reason: "bad_item" };
    }
    pb.seq++;
    await this.commit(pb);
    return null;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the close handshake, or the client sits in CLOSING and never reconnects.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
    const v = ws.deserializeAttachment() as Viewer;
    if (v?.gone) return; // already dropped and accounted for
    if (v) ws.serializeAttachment({ ...v, gone: true });
    this.broadcastRoster(ws);
    const pb = this.playback();
    if (this.reconcile(pb, Date.now(), ws)) await this.commit(pb);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, "error");
  }

  // --- R2 cleanup ------------------------------------------------------------------

  private async deleteItem(pid: string, iid: string): Promise<void> {
    await this.deletePrefix(`${pid}/${iid}/`);
    this.sql.exec("DELETE FROM objects WHERE iid = ?", iid);
    this.sql.exec("DELETE FROM items WHERE iid = ?", iid);
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await this.env.MEDIA.list({ prefix, cursor, limit: 1000 });
      if (page.objects.length) await this.env.MEDIA.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
}
