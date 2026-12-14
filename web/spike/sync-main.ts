// Milestone 3 spike: one viewer following the relay through SyncClient + Follower.
// Query: ?pid=&k=&name=
import Hls from "hls.js";
import { b64uDecode, deriveItemKey } from "../src/crypto";
import { partyHlsConfig } from "../src/keyloader";
import { Follower, SyncClient } from "../src/sync";

const q = new URLSearchParams(location.search);
const pid = q.get("pid")!;
const k = b64uDecode(q.get("k")!);
const video = document.getElementById("v") as HTMLVideoElement;
const log = document.getElementById("log")!;
const events: string[] = [];
const note = (s: string) => {
  events.push(s);
  log.textContent = events.slice(-20).join("\n");
};

let hls: Hls | null = null;
const load = (iid: string) => {
  hls?.destroy();
  hls = new Hls(partyHlsConfig((i) => deriveItemKey(k, pid, i)));
  hls.on(Hls.Events.ERROR, (_e, d) => d.fatal && note(`hls fatal ${d.details}`));
  hls.loadSource(`/v1/p/${pid}/i/${iid}/index.m3u8`);
  hls.attachMedia(video);
  note(`load ${iid}`);
};

const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/p/${pid}/ws`;
let follower: Follower;
const sync = new SyncClient(wsUrl, q.get("name") ?? "viewer", {
  state: (s) => {
    note(`state seq=${s.seq} ${s.iid} playing=${s.playing} pos=${s.pos.toFixed(2)} waiting=${s.waiting}${s.countdown_until ? " countdown" : ""}`);
    follower.apply(s);
  },
  nack: (n) => note(`nack ${n.reason}`),
});
follower = new Follower(video, sync, load);
sync.connect();
(window as any).__sync = { sync, video, follower, events };
