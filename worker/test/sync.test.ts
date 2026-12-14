import { SELF, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Party } from "../src/party";

const KEY = "test-host-key";
const auth = { Authorization: `Bearer ${KEY}` };
const base = "https://relay.test";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => B32[b & 31]).join("");
const I1 = "i_aaaaaaaaaaaaaaaa";
const I2 = "i_bbbbbbbbbbbbbbbb";
const I3 = "i_cccccccccccccccc";
let PID = "";

const host = (method: string, path: string, body?: unknown) =>
  SELF.fetch(base + path, { method, headers: auth, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });

const playlist = (iid: string, seconds: number, end = false) =>
  ["#EXTM3U", "#EXT-X-TARGETDURATION:4",
    ...Array.from({ length: Math.ceil(seconds / 4) }, (_, i) => [`#EXT-X-KEY:METHOD=AES-128,URI="partykey:${iid}",IV=0x${i.toString(16).padStart(32, "0")}`,
      `#EXTINF:${Math.min(4, seconds - i * 4).toFixed(6)},`, `seg_${String(i).padStart(6, "0")}.ts`]).flat(),
    ...(end ? ["#EXT-X-ENDLIST"] : []), ""].join("\n");

const buffer = async (iid: string, seconds: number, end = false) => {
  expect((await host("PUT", `/v1/p/${PID}/i/${iid}/index.m3u8`, playlist(iid, seconds, end))).status).toBe(201);
};

async function setup(durations = [1440, 1440, 1440], autoadvance = true) {
  PID = "p_" + rnd(26);
  expect((await host("PUT", `/v1/p/${PID}`, { ends_at: Date.now() + 3600_000, autoadvance })).status).toBe(200);
  const items = [I1, I2, I3].slice(0, durations.length).map((iid, i) => ({ iid, meta: "bWV0YQ", duration_s: durations[i] }));
  expect((await host("PUT", `/v1/p/${PID}/queue`, items)).status).toBe(204);
}

const stub = () => env.PARTY.get(env.PARTY.idFromName(PID)) as DurableObjectStub<Party>;

class Client {
  msgs: any[] = [];
  closed: { code: number } | null = null;
  private waiters: (() => void)[] = [];
  constructor(public ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      this.msgs.push(JSON.parse(e.data as string));
      this.waiters.splice(0).forEach((w) => w());
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code };
      this.waiters.splice(0).forEach((w) => w());
    });
  }
  static async connect(name?: string, sid?: string): Promise<Client> {
    const res = await SELF.fetch(`${base}/v1/p/${PID}/ws`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    res.webSocket!.accept();
    const c = new Client(res.webSocket!);
    if (name) {
      c.send({ type: "hello", name, ...(sid ? { sid } : {}) });
      await c.next("welcome");
    }
    return c;
  }
  send(m: object) {
    this.ws.send(JSON.stringify(m));
  }
  /** Waits for the next message of `type` arriving after the current mark. */
  async next(type: string, pred: (m: any) => boolean = () => true, timeout = 2000): Promise<any> {
    const start = this.mark;
    const end = Date.now() + timeout;
    for (;;) {
      const i = this.msgs.findIndex((m, j) => j >= start && m.type === type && pred(m));
      if (i >= 0) {
        this.mark = i + 1;
        return this.msgs[i];
      }
      if (Date.now() > end || this.closed) throw new Error(`no ${type}; got ${JSON.stringify(this.msgs.slice(start))}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }
  mark = 0;
  last(type: string) {
    return [...this.msgs].reverse().find((m) => m.type === type);
  }
  async cmd(op: string, extra: object = {}) {
    const seq = this.last("state")?.seq ?? this.msgs.find((m) => m.type === "welcome").state.seq;
    this.send({ type: "cmd", seq, op, ...extra });
  }
}

beforeEach(async () => {
  await setup();
});

describe("joining", () => {
  it("welcome carries state, queue and buffers; roster on join and leave", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("alice");
    const w = a.msgs.find((m) => m.type === "welcome");
    expect(w.state).toMatchObject({ type: "state", seq: 0, iid: I1, playing: false, pos: 0, waiting: false });
    expect(w.queue.map((i: any) => i.iid)).toEqual([I1, I2, I3]);
    expect(w.buf).toEqual([{ iid: I1, buffered_to: 40, complete: false }]);
    expect((await a.next("roster")).viewers).toEqual([{ name: "alice", ok: true }]);

    const b = await Client.connect("b".repeat(50));
    expect((await a.next("roster", (m) => m.viewers.length === 2)).viewers[1].name).toBe("b".repeat(32));
    b.ws.close(1000);
    expect((await a.next("roster")).viewers).toEqual([{ name: "alice", ok: true }]);
  });

  it("pong carries the relay clock", async () => {
    const a = await Client.connect("a");
    const before = Date.now();
    a.send({ type: "ping", t0: 123 });
    const p = await a.next("pong");
    expect(p.t0).toBe(123);
    expect(p.ts).toBeGreaterThanOrEqual(before - 5);
  });

  it("commands need hello first; unknown parties refuse the socket", async () => {
    const res = await SELF.fetch(`${base}/v1/p/p_${rnd(26)}/ws`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(404);
    await buffer(I1, 40);
    const anon = await Client.connect();
    anon.send({ type: "cmd", seq: 0, op: "play" });
    const a = await Client.connect("a");
    await a.cmd("play");
    expect((await a.next("state")).seq).toBe(1); // only a's command was applied
  });
});

describe("commands", () => {
  it("play and pause reach every viewer; pos follows the relay clock", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("a");
    const b = await Client.connect("b");
    await a.cmd("play");
    const s = await b.next("state", (m) => m.playing);
    expect(s).toMatchObject({ seq: 1, iid: I1, playing: true, pos: 0, waiting: false });
    await new Promise((r) => setTimeout(r, 300));
    await b.cmd("pause");
    const p = await a.next("state", (m) => !m.playing);
    expect(p.seq).toBe(2);
    expect(p.pos).toBeGreaterThan(0.2);
    expect(p.pos).toBeLessThan(1);
    expect(p.pos).toBeCloseTo((p.at - s.at) / 1000, 2);
  });

  it("lower seq is stale", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state");
    a.send({ type: "cmd", seq: 0, op: "pause" });
    expect(await a.next("nack")).toMatchObject({ seq: 0, reason: "stale" });
  });

  it("play needs 30 s buffered unless complete", async () => {
    const a = await Client.connect("a");
    await buffer(I1, 20);
    await a.cmd("play");
    expect(await a.next("nack")).toMatchObject({ reason: "unbuffered", max: 12 });
    await buffer(I1, 20, true);
    await a.cmd("play");
    expect((await a.next("state", (m) => m.playing)).playing).toBe(true);
  });

  it("seeks past buffered_to - 8 are denied with max", async () => {
    await buffer(I1, 100);
    const a = await Client.connect("a");
    await a.cmd("seek", { pos: 93 });
    expect(await a.next("nack")).toMatchObject({ reason: "unbuffered", max: 92 });
    await a.cmd("seek", { pos: 92 });
    expect((await a.next("state")).pos).toBe(92);
    await buffer(I1, 100, true);
    await a.cmd("seek", { pos: 99 });
    expect((await a.next("state")).pos).toBe(99);
    await a.cmd("seek", { pos: 2000 });
    expect((await a.next("nack")).reason).toBe("bad_item");
  });

  it("next and prev move through the queue, paused at 0; iid must match", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state");
    await a.cmd("next");
    expect(await a.next("state")).toMatchObject({ iid: I2, pos: 0, playing: false });
    await a.cmd("next");
    expect((await a.next("state")).iid).toBe(I3);
    await a.cmd("next");
    expect((await a.next("nack")).reason).toBe("bad_item");
    await a.cmd("prev");
    expect((await a.next("state")).iid).toBe(I2);
    await a.cmd("play", { iid: I1 });
    expect((await a.next("nack")).reason).toBe("bad_item");
  });
});

describe("ready gate", () => {
  it("pauses everyone with waiting while a viewer is not ok, resumes when all are", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("a");
    const b = await Client.connect("b");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    b.send({ type: "ready", iid: I1, ok: false, buffered_to: 1 });
    expect((await a.next("roster")).viewers).toEqual([{ name: "a", ok: true }, { name: "b", ok: false }]);
    expect(await a.next("state")).toMatchObject({ playing: false, waiting: true });
    b.send({ type: "ready", iid: I1, ok: true, buffered_to: 8 });
    expect(await a.next("state")).toMatchObject({ playing: true, waiting: false });
  });

  it("a stalled viewer leaving resumes the rest; pause clears waiting", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("a");
    const b = await Client.connect("b");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    b.send({ type: "ready", iid: I1, ok: false, buffered_to: 1 });
    await a.next("state", (m) => m.waiting);
    b.ws.close(1000);
    expect(await a.next("state")).toMatchObject({ playing: true, waiting: false });

    const c = await Client.connect("c");
    c.send({ type: "ready", iid: I1, ok: false, buffered_to: 1 });
    await a.next("state", (m) => m.waiting);
    await a.cmd("pause");
    expect(await a.next("state")).toMatchObject({ playing: false, waiting: false });
    c.send({ type: "ready", iid: I1, ok: true, buffered_to: 9 });
    await c.next("roster", (m) => m.viewers.every((v: any) => v.ok));
    expect(a.last("state").playing).toBe(false); // stays paused
  });
});

describe("auto-advance", () => {
  async function endItem() {
    // Pretend the current item started long enough ago that it has ended.
    await runInDurableObject(stub(), async (_i, state) => {
      state.storage.sql.exec("UPDATE playback SET at = at - 2000000");
    });
    await runDurableObjectAlarm(stub());
  }

  it("alarm is set at the expected end while playing", async () => {
    await setup([60, 60]);
    await buffer(I1, 40);
    const a = await Client.connect("a");
    await a.cmd("play");
    const s = await a.next("state", (m) => m.playing);
    const alarm = await runInDurableObject(stub(), (_i, st) => st.storage.getAlarm());
    expect(alarm).toBe(s.at + 60_000);
  });

  it("item end starts a 5 s countdown on the next item, then plays it", async () => {
    await buffer(I1, 40);
    await buffer(I2, 40);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    await endItem();
    const c = await a.next("state", (m) => m.iid === I2);
    expect(c).toMatchObject({ seq: 2, iid: I2, playing: false, pos: 0 });
    expect(c.countdown_until - c.at).toBe(5000);
    expect(await runInDurableObject(stub(), (_i, st) => st.storage.getAlarm())).toBe(c.countdown_until);

    await runInDurableObject(stub(), (_i, st) => st.storage.sql.exec("UPDATE playback SET countdown_until = ?", Date.now() - 1));
    await runDurableObjectAlarm(stub());
    const p = await a.next("state", (m) => m.playing);
    expect(p).toMatchObject({ iid: I2, playing: true, waiting: false });
    expect(p.countdown_until).toBeUndefined();
  });

  it("pause during the countdown cancels it", async () => {
    await buffer(I1, 40);
    await buffer(I2, 40);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    await endItem();
    await a.next("state", (m) => m.countdown_until);
    await a.cmd("pause");
    const s = await a.next("state");
    expect(s).toMatchObject({ iid: I2, playing: false, waiting: false });
    expect(s.countdown_until).toBeUndefined();
  });

  it("countdown end waits for an unbuffered next item, then plays when the upload catches up", async () => {
    await buffer(I1, 40);
    await buffer(I2, 10);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    await endItem();
    await a.next("state", (m) => m.countdown_until);
    await runInDurableObject(stub(), (_i, st) => st.storage.sql.exec("UPDATE playback SET countdown_until = ?", Date.now() - 1));
    await runDurableObjectAlarm(stub());
    expect(await a.next("state")).toMatchObject({ iid: I2, playing: false, waiting: true });
    await buffer(I2, 32);
    expect(await a.next("state")).toMatchObject({ iid: I2, playing: true, waiting: false });
  });

  it("after the last item, stop; without autoadvance, stop too", async () => {
    await setup([60], true);
    await buffer(I1, 60, true);
    const a = await Client.connect("a");
    await a.cmd("play");
    await a.next("state", (m) => m.playing);
    await endItem();
    expect(await a.next("state")).toMatchObject({ iid: I1, playing: false, pos: 60 });

    await setup([60, 60], false);
    await buffer(I1, 60, true);
    const b = await Client.connect("b");
    await b.cmd("play");
    await b.next("state", (m) => m.playing);
    await endItem();
    expect(await b.next("state")).toMatchObject({ iid: I1, playing: false, pos: 60 });
  });

  it("advancing evicts items two or more behind", async () => {
    for (const iid of [I1, I2, I3]) {
      await buffer(iid, 40);
      await host("PUT", `/v1/p/${PID}/i/${iid}/seg_000000.ts`, "x");
    }
    const a = await Client.connect("a");
    await a.cmd("next");
    await a.next("state");
    expect((await env.MEDIA.list({ prefix: `${PID}/${I1}/` })).objects).toHaveLength(2);
    await a.cmd("next");
    await a.next("state");
    expect((await env.MEDIA.list({ prefix: `${PID}/${I1}/` })).objects).toHaveLength(0);
    expect((await env.MEDIA.list({ prefix: `${PID}/${I2}/` })).objects).toHaveLength(2);
  });
});

describe("queue changes and ending", () => {
  it("queue replacement is broadcast; removing the current item moves on", async () => {
    const a = await Client.connect("a");
    await host("PUT", `/v1/p/${PID}/queue`, [{ iid: I2, meta: "eA", duration_s: 10 }, { iid: I3, meta: "eA", duration_s: 10 }]);
    expect((await a.next("queue")).items.map((i: any) => i.iid)).toEqual([I2, I3]);
    expect(await a.next("state")).toMatchObject({ iid: I2, seq: 1 });
    const s: any = await (await host("GET", `/v1/p/${PID}`)).json();
    expect(s.current_iid).toBe(I2);
  });

  it("buf is broadcast on playlist uploads", async () => {
    const a = await Client.connect("a");
    await buffer(I2, 12);
    expect(await a.next("buf")).toEqual({ type: "buf", iid: I2, buffered_to: 12, complete: false });
  });

  it("completes the close handshake when a viewer closes", async () => {
    const a = await Client.connect("a");
    a.ws.close(4000, "bye");
    for (let i = 0; i < 40 && !a.closed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(a.closed?.code).toBe(4000);
  });

  it("end sends ended and closes sockets", async () => {
    const a = await Client.connect("a");
    await host("POST", `/v1/p/${PID}/end`);
    await a.next("ended");
    for (let i = 0; i < 40 && !a.closed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(a.closed?.code).toBe(1000);
  });
});

describe("hibernation", () => {
  it("state, names and readiness survive an eviction with sockets hibernated", async () => {
    await buffer(I1, 40);
    const a = await Client.connect("alice");
    const b = await Client.connect("bob");
    await a.cmd("play");
    const playing = await a.next("state", (m) => m.playing);
    b.send({ type: "ready", iid: I1, ok: false, buffered_to: 1 });
    await a.next("state", (m) => m.waiting);

    await evictDurableObject(stub(), { webSockets: "hibernate" });

    b.send({ type: "ready", iid: I1, ok: true, buffered_to: 9 });
    expect((await a.next("roster")).viewers).toEqual([{ name: "alice", ok: true }, { name: "bob", ok: true }]);
    const resumed = await a.next("state", (m) => m.playing);
    expect(resumed.seq).toBe(playing.seq);
    a.send({ type: "ping", t0: 1 });
    expect((await a.next("pong")).t0).toBe(1);
  });
});

describe("ghost viewers", () => {
  const closed = async (c: Client) => {
    for (let i = 0; i < 40 && !c.closed; i++) await new Promise((r) => setTimeout(r, 25));
    return c.closed?.code;
  };
  /** Pretends a socket last spoke long ago, like a phone that went to sleep. */
  const silence = (name: string) =>
    runInDurableObject(stub(), (_i, state) => {
      for (const ws of state.getWebSockets()) {
        const v = ws.deserializeAttachment();
        if (v?.name === name) ws.serializeAttachment({ ...v, seen: Date.now() - 200_000 });
      }
    });

  it("a reconnect with the same page id replaces the old socket and keeps its place", async () => {
    const a = await Client.connect("alice", "page-aaaaaaaa");
    const b = await Client.connect("bob", "page-bbbbbbbb");
    await b.next("roster", (m) => m.viewers.length === 2);
    const a2 = await Client.connect("alice", "page-aaaaaaaa");
    expect(await closed(a)).toBe(4001);
    const r = await b.next("roster", (m) => m.viewers.length === 2 && m.viewers[0].name === "alice");
    expect(r.viewers.map((v: any) => v.name)).toEqual(["alice", "bob"]);
    expect(a2.closed).toBeNull();
  });

  it("different pages, or no page id, never replace each other", async () => {
    const a = await Client.connect("aenri", "page-11111111");
    await Client.connect("aenri", "page-22222222");
    await Client.connect("aenri");
    const c = await Client.connect("aenri");
    expect((await c.next("roster", (m) => m.viewers.length === 4)).viewers).toHaveLength(4);
    expect(a.closed).toBeNull();
  });

  it("a silent socket is dropped on the next message, and leaves the roster", async () => {
    const ghost = await Client.connect("ghost");
    const live = await Client.connect("live");
    await live.next("roster", (m) => m.viewers.length === 2);
    await silence("ghost");
    live.send({ type: "ping", t0: 1 });
    expect((await live.next("roster", (m) => m.viewers.length === 1)).viewers).toEqual([{ name: "live", ok: true }]);
    expect(await closed(ghost)).toBe(4408);
  });

  it("a stalled ghost stops holding the ready gate once it is dropped", async () => {
    await buffer(I1, 40);
    const live = await Client.connect("live");
    const ghost = await Client.connect("ghost");
    await live.cmd("play");
    await live.next("state", (m) => m.playing);
    ghost.send({ type: "ready", iid: I1, ok: false, buffered_to: 1 });
    await live.next("state", (m) => m.waiting);
    await silence("ghost");
    live.send({ type: "ping", t0: 2 });
    expect(await live.next("state", (m) => m.playing)).toMatchObject({ playing: true, waiting: false });
  });

  it("dropped sockets free their slot", async () => {
    const ghost = await Client.connect("ghost");
    await silence("ghost");
    const res = await SELF.fetch(`${base}/v1/p/${PID}/ws`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    expect(await closed(ghost)).toBe(4408);
  });
});

describe("rate limit", () => {
  it("ignores past 10/s and closes a flood with 4429", async () => {
    const a = await Client.connect("a");
    for (let i = 0; i < 40; i++) a.send({ type: "ping", t0: i });
    for (let i = 0; i < 40 && !a.closed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(a.closed?.code).toBe(4429);
    expect(a.msgs.filter((m) => m.type === "pong").length).toBeLessThanOrEqual(10);
  });

  it("a short burst is only trimmed", async () => {
    const a = await Client.connect("a");
    for (let i = 0; i < 15; i++) a.send({ type: "ping", t0: i });
    await a.next("pong", (m) => m.t0 === 8);
    await new Promise((r) => setTimeout(r, 200));
    expect(a.closed).toBeNull();
  });
});
