import { describe, expect, it } from "vitest";
import { readJoin } from "../src/join";
import { b64uEncode } from "../src/crypto";

const PID = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const K = new Uint8Array(32).map((_, i) => i);
const KS = b64uEncode(K);

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
  key() { return null; }
  get length() { return this.m.size; }
}

function run(path: string, hash: string, session = new MemStorage()) {
  const calls: string[] = [];
  const history = { replaceState: (_s: unknown, _t: string, url?: string | URL | null) => { calls.push(String(url)); } };
  const r = readJoin({ pathname: path, search: "", hash }, history, session as unknown as Storage);
  return { r, calls, session };
}

describe("readJoin", () => {
  it("reads the key, stores it and strips the fragment", () => {
    const { r, calls, session } = run(`/p/${PID}`, `#k=${KS}`);
    expect(r).toEqual({ ok: true, pid: PID, k: K });
    expect(calls).toEqual([`/p/${PID}`]);
    expect(session.getItem(`wp:k:${PID}`)).toBe(KS);
  });

  it("a reload without the fragment uses sessionStorage", () => {
    const { session } = run(`/p/${PID}`, `#k=${KS}`);
    const { r, calls } = run(`/p/${PID}`, "", session);
    expect(r).toEqual({ ok: true, pid: PID, k: K });
    expect(calls).toEqual([]);
  });

  it("no key anywhere", () => {
    expect(run(`/p/${PID}`, "").r).toEqual({ ok: false, error: "no_key" });
    expect(run(`/p/${PID}`, "#x=1").r).toEqual({ ok: false, error: "no_key" });
  });

  it("bad keys are rejected and still stripped", () => {
    const short = run(`/p/${PID}`, "#k=abc");
    expect(short.r).toEqual({ ok: false, error: "bad_key" });
    expect(short.calls).toHaveLength(1);
    expect(run(`/p/${PID}`, `#k=${KS.slice(0, -1)}!`).r).toEqual({ ok: false, error: "bad_key" });
  });

  it("keys are per party", () => {
    const { session } = run(`/p/${PID}`, `#k=${KS}`);
    expect(run(`/p/p_bbbbbbbbbbbbbbbbbbbbbbbbbb`, "", session).r).toEqual({ ok: false, error: "no_key" });
  });

  it("bad paths", () => {
    expect(run("/", "").r).toEqual({ ok: false, error: "no_party" });
    expect(run("/p/nope", `#k=${KS}`).r).toEqual({ ok: false, error: "no_party" });
    expect(run(`/p/${PID}/x`, `#k=${KS}`).r).toEqual({ ok: false, error: "no_party" });
  });
});
