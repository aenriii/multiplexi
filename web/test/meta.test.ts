import { describe, expect, it } from "vitest";
import { deriveMetaKey, sealBlob } from "../src/crypto";
import { decryptQueue, fmtTime, groupQueue, maxSeek } from "../src/meta";

const PID = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const enc = new TextEncoder();

describe("queue metadata", () => {
  it("decrypts, keeps order, groups consecutive items and survives junk", async () => {
    const mk = await deriveMetaKey(new Uint8Array(32), PID);
    const seal = (o: object) => sealBlob(mk, enc.encode(JSON.stringify(o)));
    const items = [
      { iid: "i_1", meta: await seal({ title: "Movie A", group: "Movies", label: "Movie A" }), duration_s: 1 },
      { iid: "i_2", meta: await seal({ title: "e1", group: "Show, S1", label: "S01E01 · Pilot", subs: ["eng", "BAD", "jpn"] }), duration_s: 1 },
      { iid: "i_3", meta: await seal({ title: "e2", group: "Show, S1", label: "S01E02" }), duration_s: 1 },
      { iid: "i_4", meta: "garbage", duration_s: 1 },
      { iid: "i_5", meta: await seal({ title: "Movie B", group: "Movies", label: "Movie B" }), duration_s: 1 },
    ];
    const es = await decryptQueue(mk, items);
    expect(es.map((e) => e.info.label)).toEqual(["Movie A", "S01E01 · Pilot", "S01E02", "(unreadable)", "Movie B"]);
    expect(es[1].info.subs).toEqual(["eng", "jpn"]);
    expect(groupQueue(es).map((g) => [g.group, g.entries.length])).toEqual([["Movies", 1], ["Show, S1", 2], ["", 1], ["Movies", 1]]);
  });

  it("maxSeek: 8 s short of the upload unless complete", () => {
    expect(maxSeek(undefined, 100)).toBe(0);
    expect(maxSeek({ buffered_to: 50, complete: false }, 100)).toBe(42);
    expect(maxSeek({ buffered_to: 5, complete: false }, 100)).toBe(0);
    expect(maxSeek({ buffered_to: 100, complete: true }, 100)).toBe(100);
  });

  it("fmtTime", () => {
    expect(fmtTime(0)).toBe("0:00");
    expect(fmtTime(65.9)).toBe("1:05");
    expect(fmtTime(3725)).toBe("1:02:05");
    expect(fmtTime(NaN)).toBe("0:00");
  });
});
