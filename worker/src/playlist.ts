// Parses an uploaded index.m3u8: total #EXTINF duration and whether it has
// #EXT-X-ENDLIST. Also checks that every URI is a bare segment name and every
// key is this item's partykey:, so a playlist can never point viewers elsewhere.

const SEGMENT = /^seg_\d{1,6}\.(m4s|ts)$/;

export type Playlist = { ok: true; buffered_to: number; complete: boolean } | { ok: false; error: string };

export function parsePlaylist(text: string, iid: string): Playlist {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== "#EXTM3U") return { ok: false, error: "missing #EXTM3U" };
  let total = 0;
  let complete = false;
  let keyed = false;
  for (const line of lines) {
    if (line === "") continue;
    if (line.startsWith("#EXTINF:")) {
      const d = parseFloat(line.slice(8));
      if (!(d >= 0)) return { ok: false, error: "bad #EXTINF" };
      total += d;
    } else if (line === "#EXT-X-ENDLIST") {
      complete = true;
    } else if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-MAP:")) {
      const uri = /URI="([^"]*)"/.exec(line)?.[1];
      const want = line.startsWith("#EXT-X-KEY:") ? `partykey:${iid}` : "init.mp4";
      if (line.includes("METHOD=NONE")) return { ok: false, error: "unencrypted segments" };
      if (uri !== want) return { ok: false, error: `unexpected URI ${uri}` };
      if (line.startsWith("#EXT-X-KEY:")) keyed = true;
    } else if (!line.startsWith("#")) {
      if (!SEGMENT.test(line)) return { ok: false, error: `unexpected segment URI ${line.slice(0, 64)}` };
      if (!keyed) return { ok: false, error: "segment before #EXT-X-KEY" };
    }
  }
  return { ok: true, buffered_to: Math.round(total * 1000) / 1000, complete };
}
