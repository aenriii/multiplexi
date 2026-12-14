// Milestone 1 spike: play ffmpeg's AES-128 HLS through the partykey loader.
// Query: ?src=http://localhost:5200/ts/index.m3u8&pid=&k=&key=party|none|wrong
import Hls from "hls.js";
import { b64uDecode, deriveItemKey } from "../src/crypto";
import { partyLoader } from "../src/keyloader";

const q = new URLSearchParams(location.search);
const video = document.getElementById("v") as HTMLVideoElement;
const log = document.getElementById("log")!;
const result = { keyRequests: [] as string[], errors: [] as string[], fatal: false };
(window as any).__spike = result;
const say = (s: string) => (log.textContent += s + "\n");

const pid = q.get("pid")!;
const k = b64uDecode(q.get("k")!);
const mode = q.get("key") ?? "party";

const getKey = async (iid: string) => {
  result.keyRequests.push(iid);
  return mode === "wrong" ? crypto.getRandomValues(new Uint8Array(16)) : deriveItemKey(k, pid, iid);
};

const hls = new Hls(mode === "none" ? {} : { loader: partyLoader(getKey) });
hls.on(Hls.Events.ERROR, (_e, d) => {
  result.errors.push(`${d.details}${d.fatal ? " (fatal)" : ""}`);
  if (d.fatal) result.fatal = true;
  say(`error: ${d.details} fatal=${d.fatal}`);
});
hls.on(Hls.Events.MANIFEST_PARSED, () => video.play());
hls.loadSource(q.get("src")!);
hls.attachMedia(video);
