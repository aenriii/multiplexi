import { SELF, env, runDurableObjectAlarm } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parsePlaylist } from "../src/playlist";

const KEY = "test-host-key";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const randomPid = () => "p_" + Array.from(crypto.getRandomValues(new Uint8Array(26)), (b) => B32[b & 31]).join("");
// Storage is shared across tests in this file, so each test gets its own party.
let PID = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
beforeEach(() => {
  PID = randomPid();
});
const IID = "i_aaaaaaaaaaaaaaaa";
const IID2 = "i_bbbbbbbbbbbbbbbb";
const base = "https://relay.test";
const auth = { Authorization: `Bearer ${KEY}` };

const req = (method: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  SELF.fetch(base + path, { method, ...init });
const host = (method: string, path: string, body?: BodyInit | object, headers: Record<string, string> = {}) =>
  req(method, path, {
    headers: { ...auth, ...headers },
    body: body === undefined ? undefined : typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body),
  });

const playlist = (n: number, end = false) =>
  ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:4", "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:EVENT",
    ...Array.from({ length: n }, (_, i) => [`#EXT-X-KEY:METHOD=AES-128,URI="partykey:${IID}",IV=0x${i.toString(16).padStart(32, "0")}`,
      "#EXTINF:4.000000,", `seg_${String(i).padStart(6, "0")}.ts`]).flat(),
    ...(end ? ["#EXT-X-ENDLIST"] : []), ""].join("\n");

async function setup(max_bytes?: number) {
  const r = await host("PUT", `/v1/p/${PID}`, { ends_at: Date.now() + 3600_000, ...(max_bytes ? { max_bytes } : {}) });
  expect(r.status).toBe(200);
  const q = await host("PUT", `/v1/p/${PID}/queue`, [
    { iid: IID, meta: "bWV0YQ", duration_s: 1440 },
    { iid: IID2, meta: "bWV0YTI", duration_s: 1440 },
  ]);
  expect(q.status).toBe(204);
}

async function r2Keys(prefix = `${PID}/`) {
  return (await env.MEDIA.list({ prefix })).objects.map((o) => o.key).sort();
}

describe("host auth", () => {
  const routes: [string, string][] = [
    ["PUT", `/v1/p/${PID}`], ["GET", `/v1/p/${PID}`], ["PUT", `/v1/p/${PID}/queue`],
    ["PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`], ["POST", `/v1/p/${PID}/end`],
  ];
  for (const [m, p] of routes) {
    it(`${m} ${p.replace(PID, "{pid}")} rejects missing and wrong keys`, async () => {
      expect((await req(m, p, { body: m === "GET" ? undefined : "{}" })).status).toBe(401);
      expect((await req(m, p, { headers: { Authorization: "Bearer nope" }, body: m === "GET" ? undefined : "{}" })).status).toBe(401);
      expect((await req(m, p, { headers: { Authorization: KEY }, body: m === "GET" ? undefined : "{}" })).status).toBe(401);
    });
  }
});

describe("validation", () => {
  const bad = [
    `/v1/p/p_short/i/${IID}/seg_000000.ts`,
    `/v1/p/P_AAAAAAAAAAAAAAAAAAAAAAAAAA/i/${IID}/seg_000000.ts`,
    `/v1/p/{pid}/i/i_short/seg_000000.ts`,
    `/v1/p/{pid}/i/${IID}/seg_0000000.ts`,
    `/v1/p/{pid}/i/${IID}/seg_1.mp4`,
    `/v1/p/{pid}/i/${IID}/index.m3u`,
    `/v1/p/{pid}/i/${IID}/sub_english.vtt.enc`,
    `/v1/p/{pid}/i/${IID}/%2e%2e`,
    `/v1/p/{pid}/i/${IID}/..%2Fx`,
    `/v1/p/{pid}/i/${IID}/seg_000000.ts%2F`,
    `/v1/p/{pid}/i/${IID}%2Fseg_000000.ts/x`,
    `/v1/p/{pid}%2Fi/${IID}/seg_000000.ts`,
  ];
  for (const p of bad) {
    it(`rejects ${p.replace(IID, "{iid}")}`, async () => {
      await setup();
      const g = await req("GET", p.replaceAll("{pid}", PID));
      const u = await host("PUT", p.replaceAll("{pid}", PID), "x");
      // 400 from validation, or 404 when URL normalisation leaves no route; never stored or served.
      expect([400, 404]).toContain(g.status);
      expect([400, 404]).toContain(u.status);
      expect(await r2Keys()).toEqual([]);
    });
  }
  it("rejects dot segments even after URL normalisation", async () => {
    await setup();
    await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, "x");
    for (const p of [`/v1/p/${PID}/i/${IID}/../../x/i/${IID}/seg_000000.ts`, `/v1/p/${PID}/i/../../../${PID}/i/${IID}/seg_000000.ts/..`]) {
      expect([400, 404]).toContain((await req("GET", p)).status);
      expect([400, 404]).toContain((await host("PUT", p, "y")).status);
    }
    expect(await r2Keys()).toEqual([`${PID}/${IID}/seg_000000.ts`]);
  });
  it("rejects bad party and queue bodies", async () => {
    expect((await host("PUT", `/v1/p/${PID}`, { ends_at: Date.now() - 1 })).status).toBe(400);
    expect((await host("PUT", `/v1/p/${PID}`, { ends_at: Date.now() + 49 * 3600_000 })).status).toBe(400);
    expect((await host("PUT", `/v1/p/${PID}`, "not json")).status).toBe(400);
    await setup();
    const many = Array.from({ length: 51 }, (_, i) => ({ iid: `i_${"a".repeat(14)}${"abcdefghijklmnopqrstuvwxyz234567"[i >> 5]}${"abcdefghijklmnopqrstuvwxyz234567"[i & 31]}`, meta: "x", duration_s: 1 }));
    expect((await host("PUT", `/v1/p/${PID}/queue`, many)).status).toBe(400);
    expect((await host("PUT", `/v1/p/${PID}/queue`, [{ iid: IID, meta: "plain text!", duration_s: 1 }])).status).toBe(400);
    expect((await host("PUT", `/v1/p/${PID}/queue`, [{ iid: IID, meta: "x", duration_s: 1 }, { iid: IID, meta: "x", duration_s: 1 }])).status).toBe(400);
  });
  it("unknown routes and methods", async () => {
    expect((await req("GET", "/v1/nope")).status).toBe(404);
    expect((await req("DELETE", `/v1/p/${PID}`, { headers: auth })).status).toBe(405);
  });
});

describe("uploads and fetches", () => {
  it("stores segments, parses the playlist and serves ranges", async () => {
    await setup();
    const seg = new Uint8Array(1000).map((_, i) => i & 255);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, seg)).status).toBe(201);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000001.ts`, seg)).status).toBe(201);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/index.m3u8`, playlist(2))).status).toBe(201);

    let s: any = await (await host("GET", `/v1/p/${PID}`)).json();
    expect(s.current_iid).toBe(IID);
    expect(s.items[0]).toEqual({ iid: IID, buffered_to: 8, complete: false, bytes: 2000 + playlist(2).length });
    expect(s.items[1]).toEqual({ iid: IID2, buffered_to: 0, complete: false, bytes: 0 });

    // Playlist replacement counts only its new size.
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/index.m3u8`, playlist(2, true))).status).toBe(201);
    s = await (await host("GET", `/v1/p/${PID}`)).json();
    expect(s.items[0].complete).toBe(true);
    expect(s.bytes_used).toBe(2000 + playlist(2, true).length);

    const pl = await req("GET", `/v1/p/${PID}/i/${IID}/index.m3u8`);
    expect(pl.status).toBe(200);
    expect(pl.headers.get("Cache-Control")).toBe("no-store");
    expect(await pl.text()).toBe(playlist(2, true));

    const full = await req("GET", `/v1/p/${PID}/i/${IID}/seg_000000.ts`);
    expect(full.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(full.headers.get("Content-Type")).toBe("video/mp2t");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(seg);

    const part = await req("GET", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, { headers: { Range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe("bytes 10-19/1000");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(seg.slice(10, 20));

    const tail = await req("GET", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, { headers: { Range: "bytes=-5" } });
    expect(tail.headers.get("Content-Range")).toBe("bytes 995-999/1000");

    expect((await req("GET", `/v1/p/${PID}/i/${IID}/seg_000009.ts`)).status).toBe(404);
  });

  it("accepts chunked bodies", async () => {
    await setup();
    const stream = new ReadableStream({
      start(c) { for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(256).fill(i)); c.close(); },
    });
    const r = await SELF.fetch(`${base}/v1/p/${PID}/i/${IID}/seg_000000.ts`, { method: "PUT", headers: auth, body: stream, duplex: "half" } as RequestInit);
    expect(r.status).toBe(201);
    expect((await env.MEDIA.head(`${PID}/${IID}/seg_000000.ts`))?.size).toBe(1024);
  });

  it("rejects bodies over 32 MiB with 413", async () => {
    await setup();
    const big = new Uint8Array(32 * 1024 * 1024 + 1);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, big)).status).toBe(413);
    expect(await r2Keys()).toEqual([]);
  });

  it("returns 507 past max_bytes", async () => {
    await setup(2500);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, new Uint8Array(2000))).status).toBe(201);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000001.ts`, new Uint8Array(1000))).status).toBe(507);
    // Replacing an existing object with a same-size one still fits.
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, new Uint8Array(2000))).status).toBe(201);
  });

  it("rejects uploads for unknown parties, unqueued items and plaintext playlists", async () => {
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, "x")).status).toBe(404);
    await setup();
    expect((await host("PUT", `/v1/p/${PID}/i/i_cccccccccccccccc/seg_000000.ts`, "x")).status).toBe(409);
    const plain = "#EXTM3U\n#EXTINF:4.0,\nseg_000000.ts\n";
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/index.m3u8`, plain)).status).toBe(400);
    const elsewhere = playlist(1).replace("seg_000000.ts", "https://evil.example/x.ts");
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/index.m3u8`, elsewhere)).status).toBe(400);
  });

  it("removing an item from the queue deletes its objects", async () => {
    await setup();
    await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, "a");
    await host("PUT", `/v1/p/${PID}/i/${IID2}/seg_000000.ts`, "b");
    await host("PUT", `/v1/p/${PID}/queue`, [{ iid: IID2, meta: "x", duration_s: 10 }]);
    expect(await r2Keys()).toEqual([`${PID}/${IID2}/seg_000000.ts`]);
    const s: any = await (await host("GET", `/v1/p/${PID}`)).json();
    expect(s.bytes_used).toBe(1);
  });
});

describe("ending", () => {
  it("end deletes every object and the party", async () => {
    await setup();
    for (let i = 0; i < 5; i++) await host("PUT", `/v1/p/${PID}/i/${IID}/seg_00000${i}.ts`, "x");
    await host("PUT", `/v1/p/${PID}/i/${IID2}/seg_000000.ts`, "x");
    expect((await r2Keys()).length).toBe(6);
    expect((await host("POST", `/v1/p/${PID}/end`)).status).toBe(204);
    expect(await r2Keys()).toEqual([]);
    expect((await host("GET", `/v1/p/${PID}`)).status).toBe(404);
    expect((await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, "x")).status).toBe(404);
  });

  it("expiry alarm ends the party", async () => {
    await setup();
    await host("PUT", `/v1/p/${PID}/i/${IID}/seg_000000.ts`, "x");
    const stub = env.PARTY.get(env.PARTY.idFromName(PID));
    expect(await runDurableObjectAlarm(stub)).toBe(true); // not yet due: re-arms
    expect(await r2Keys()).toHaveLength(1);
    await host("PUT", `/v1/p/${PID}`, { ends_at: Date.now() + 50 });
    await new Promise((r) => setTimeout(r, 60));
    await runDurableObjectAlarm(stub);
    expect(await r2Keys()).toEqual([]);
    expect((await host("GET", `/v1/p/${PID}`)).status).toBe(404);
  });
});

describe("parsePlaylist", () => {
  it("sums EXTINF and spots ENDLIST", () => {
    expect(parsePlaylist(playlist(3), IID)).toEqual({ ok: true, buffered_to: 12, complete: false });
    expect(parsePlaylist(playlist(3, true), IID)).toEqual({ ok: true, buffered_to: 12, complete: true });
  });
  it("rejects a key for another item", () => {
    expect(parsePlaylist(playlist(1), IID2).ok).toBe(false);
  });
});

describe("assets", () => {
  it("serves the web app for /p/*", async () => {
    const r = await req("GET", `/p/${PID}`, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("<html");
  });
});
