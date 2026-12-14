// Milestone 3 acceptance: two browser tabs on one party stay within 0.5 s
// through play, seek, pause, resume and an auto-advance countdown.
// Needs a running relay (wrangler dev) with a party whose two items are
// fully uploaded. Usage: node spike/sync-run.mjs JOIN_LINK
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const link = new URL(process.argv[2]);
const pid = link.pathname.split("/")[2];
const k = new URLSearchParams(link.hash.slice(1)).get("k");

const server = await createServer({
  root: join(new URL(".", import.meta.url).pathname, ".."),
  server: { port: 5197, strictPort: true, proxy: { "/v1": { target: link.origin, ws: true } } },
  logLevel: "warn",
});
await server.listen();
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? execFileSync("which", ["google-chrome"]).toString().trim(),
  args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
});

async function viewer(name, skewMs) {
  const ctx = await browser.newContext();
  // Skew this tab's Date.now() to prove the relay clock offset is doing the work.
  if (skewMs) await ctx.addInitScript((s) => { const real = Date.now; Date.now = () => real() + s; }, skewMs);
  const page = await ctx.newPage();
  await page.goto(`http://localhost:5197/spike/sync.html?${new URLSearchParams({ pid, k, name })}`);
  return page;
}

const a = await viewer("alice", 0);
const b = await viewer("bob", 2500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sample = (p) => p.evaluate(() => {
  const { sync, video } = window.__sync;
  // Wall clock from performance, which the skew above does not touch.
  return { wall: performance.timeOrigin + performance.now(), t: video.currentTime, paused: video.paused,
    iid: sync.state?.iid, playing: sync.state?.playing, offset: sync.offset, rate: video.playbackRate };
});
const cmd = (p, op, extra = {}) => p.evaluate(([op, extra]) => window.__sync.sync.cmd(op, extra), [op, extra]);

/** Difference between the tabs' playheads, projected to the same wall-clock instant. */
async function gap() {
  const [x, y] = await Promise.all([sample(a), sample(b)]);
  const yAtX = y.t + (y.paused ? 0 : (x.wall - y.wall) / 1000);
  return { gap: x.t - yAtX, x, y };
}

const failures = [];
async function watch(label, seconds, { maxGap = 0.5, settle = 3, playing = true } = {}) {
  await sleep(settle * 1000);
  let worst = 0, n = 0, sum = 0, last;
  const first = await gap();
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    last = await gap();
    if (last.x.iid !== last.y.iid) { failures.push(`${label}: different items`); break; }
    worst = Math.max(worst, Math.abs(last.gap));
    sum += Math.abs(last.gap); n++;
  }
  // Both tabs must actually be moving (or both still) for the gap to mean anything.
  const moved = Math.min(last.x.t - first.x.t, last.y.t - first.y.t);
  const motionOk = playing ? moved > (seconds - 1.5) * 0.9 : Math.abs(last.x.t - first.x.t) < 0.01 && last.x.paused && last.y.paused;
  const ok = worst <= maxGap && motionOk;
  if (worst > maxGap) failures.push(`${label}: worst gap ${worst.toFixed(3)} s`);
  if (!motionOk) failures.push(`${label}: expected ${playing ? "playback to advance" : "both paused"}, moved ${moved.toFixed(2)} s`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}: worst ${(worst * 1000).toFixed(0)} ms, mean ${(sum / n * 1000).toFixed(0)} ms over ${n} samples ` +
    `(a ${last.x.t.toFixed(1)} s ${last.x.paused ? "paused" : "playing"}, b offset ${(last.y.offset / 1000).toFixed(2)} s)`);
  return last;
}

await sleep(2500); // connect, clock pings
// Earlier runs may have left the party elsewhere: go back to item 1, at 0, paused.
for (let i = 0; i < 50; i++) {
  const st = await a.evaluate(() => ({ cur: window.__sync.sync.state?.iid, first: window.__sync.sync.queue[0]?.iid }));
  if (st.cur === st.first) break;
  await cmd(a, "prev");
  await sleep(300);
}
await cmd(a, "pause");
await sleep(300);
await cmd(a, "seek", { pos: 0 });
await sleep(2500); // item 1 loading in both tabs
await cmd(a, "play");
await watch("playing from 0", 10);
await cmd(b, "seek", { pos: 20 });
let s = await watch("after bob seeks to 20 s", 6);
if (s.x.t < 20 || s.x.t > 30) failures.push(`seek landed at ${s.x.t}`);
await cmd(a, "pause");
s = await watch("paused by alice", 3, { playing: false });
if (!s.x.paused || !s.y.paused) failures.push("not paused in both tabs");
await cmd(b, "play");
s = await watch("resumed by bob, through end of item 1", 12);
// Item 1 is 45 s; wait for the auto-advance countdown, then item 2.
for (let i = 0; i < 40; i++) {
  s = await gap();
  if (s.x.iid !== (await a.evaluate(() => window.__sync.sync.queue[0].iid)) && s.x.playing) break;
  await sleep(500);
}
const ev = await a.evaluate(() => window.__sync.events.filter((e) => e.includes("countdown")).length);
if (!ev) failures.push("no countdown state seen");
console.log(`${ev ? "PASS" : "FAIL"}  countdown before item 2`);
await watch("item 2 after auto-advance", 10, { settle: 1 });
// Drop bob's socket abnormally; the client must back off, reconnect, and resync from welcome.
await b.evaluate(() => { window.__oldWs = window.__sync.sync["ws"]; window.__oldWs.close(4000); });
await watch("bob after a dropped connection", 5, { settle: 2 });
const re = await b.evaluate(() => ({ fresh: window.__sync.sync["ws"] !== window.__oldWs, open: window.__sync.sync["ws"].readyState === 1, oldState: window.__oldWs.readyState }));
const reOk = re.fresh && re.open && re.oldState === 3;
if (!reOk) failures.push(`reconnect: ${JSON.stringify(re)}`);
console.log(`${reOk ? "PASS" : "FAIL"}  bob reconnected on a new socket`);

await browser.close();
await server.close();
console.log(failures.length ? `\n${failures.length} failure(s):\n  ${failures.join("\n  ")}` : "\nall sync checks passed");
process.exit(failures.length ? 1 : 0);
