// Viewer-side subtitle look: size, colour, background, outline and height.
// Local only (localStorage); never sent anywhere.

export type SubStyle = {
  /** Percent of the browser's default cue size. */
  size: number;
  color: SubColor;
  /** Opacity of the box behind the text, 0..1. */
  background: number;
  outline: boolean;
  /** Raise cues this many percent of the video height from the bottom; null keeps their own positions. */
  lift: number | null;
};

export const SUB_COLORS = { white: "#ffffff", yellow: "#ffe14d", cyan: "#7fe7ff", green: "#9dff8a" } as const;
export type SubColor = keyof typeof SUB_COLORS;

export const DEFAULT_SUB_STYLE: SubStyle = { size: 100, color: "white", background: 0.5, outline: true, lift: null };
const KEY = "wp:substyle";

const clamp = (x: unknown, lo: number, hi: number, dflt: number) =>
  typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt;

/** Reads saved settings, repairing anything out of range (they end up inside a <style>). */
export function loadSubStyle(storage: Pick<Storage, "getItem">): SubStyle {
  let raw: any = {};
  try {
    raw = JSON.parse(storage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    // ignore corrupt settings
  }
  return sanitize(raw);
}

export function sanitize(raw: any): SubStyle {
  const d = DEFAULT_SUB_STYLE;
  return {
    size: clamp(raw.size, 50, 250, d.size),
    color: Object.hasOwn(SUB_COLORS, raw.color) ? raw.color : d.color,
    background: clamp(raw.background, 0, 1, d.background),
    outline: typeof raw.outline === "boolean" ? raw.outline : d.outline,
    lift: raw.lift === null || raw.lift === undefined ? null : clamp(raw.lift, 0, 45, 5),
  };
}

export function saveSubStyle(storage: Pick<Storage, "setItem">, s: SubStyle): void {
  storage.setItem(KEY, JSON.stringify(sanitize(s)));
}

/** CSS for the ::cue pseudo-element; every value comes from sanitize(). */
export function cueCss(raw: SubStyle): string {
  const s = sanitize(raw);
  const shadow = s.outline ? "0 0 2px #000, 0 0 3px #000, 1px 1px 2px #000" : "none";
  return (
    `video::cue { font-size: ${s.size}%; color: ${SUB_COLORS[s.color]}; ` +
    `background-color: rgba(0, 0, 0, ${s.background}); text-shadow: ${shadow}; }`
  );
}

type CueLike = { line: number | "auto"; snapToLines: boolean; lineAlign?: string };
const original = new WeakMap<object, { line: number | "auto"; snapToLines: boolean; lineAlign?: string }>();

/** Moves cues to `lift` percent above the bottom, or restores their own positions when null. */
export function positionCues(cues: Iterable<CueLike> | null | undefined, lift: number | null): void {
  for (const cue of cues ?? []) {
    if (!original.has(cue)) original.set(cue, { line: cue.line, snapToLines: cue.snapToLines, lineAlign: cue.lineAlign });
    if (lift === null) {
      Object.assign(cue, original.get(cue));
    } else {
      cue.snapToLines = false;
      cue.line = 100 - lift;
      cue.lineAlign = "end";
    }
  }
}
