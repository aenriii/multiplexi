import { describe, expect, it } from "vitest";
import { DEFAULT_SUB_STYLE, cueCss, loadSubStyle, positionCues, sanitize } from "../src/subs";

const store = (v: string | null) => ({ getItem: () => v });

describe("subtitle style", () => {
  it("defaults when nothing or junk is saved", () => {
    expect(loadSubStyle(store(null))).toEqual(DEFAULT_SUB_STYLE);
    expect(loadSubStyle(store("{not json"))).toEqual(DEFAULT_SUB_STYLE);
  });

  it("repairs out-of-range and hostile values before they reach CSS", () => {
    const s = sanitize({ size: 9999, color: "red; } body { display: none", background: -3, outline: "yes", lift: 80 });
    expect(s).toEqual({ size: 250, color: "white", background: 0, outline: true, lift: 45 });
    const css = cueCss({ ...s, size: "1px; } * {" as unknown as number });
    expect(css).not.toContain("}  *");
    expect(css.match(/[{}]/g)).toEqual(["{", "}"]);
  });

  it("builds ::cue CSS", () => {
    expect(cueCss({ size: 150, color: "yellow", background: 0, outline: false, lift: null })).toBe(
      "video::cue { font-size: 150%; color: #ffe14d; background-color: rgba(0, 0, 0, 0); text-shadow: none; }",
    );
  });

  it("raises cues and restores their own positions", () => {
    const cue = { line: "auto" as number | "auto", snapToLines: true, lineAlign: "start" };
    const top = { line: 0 as number | "auto", snapToLines: false, lineAlign: "start" };
    positionCues([cue, top], 12);
    expect(cue).toEqual({ line: 88, snapToLines: false, lineAlign: "end" });
    expect(top.line).toBe(88);
    positionCues([cue, top], 20);
    expect(cue.line).toBe(80);
    positionCues([cue, top], null);
    expect(cue).toEqual({ line: "auto", snapToLines: true, lineAlign: "start" });
    expect(top).toEqual({ line: 0, snapToLines: false, lineAlign: "start" });
  });
});
