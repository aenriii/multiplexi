// Milestone 4 browser test against the real app served by `wrangler dev`.
// Usage (via run.sh): node web/e2e/app.mjs JOIN_LINK API_KEY_FILE
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const [linkArg, keyFile] = process.argv.slice(2);
const link = new URL(linkArg);
const origin = link.origin;
const pid = link.pathname.split("/")[2];
const apiKey = readFileSync(keyFile, "utf8").trim();

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? execFileSync("which", ["google-chrome"]).toString().trim(),
  args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
});
const shots = process.env.SHOTS;
const shot = async (p, name) => shots && p.screenshot({ path: `${shots}/${name}.png` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    try {
      if ((v = await fn())) return v;
    } catch {}
    await sleep(250);
  }
  return v;
}

async function viewer(name) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 720 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`  [${name}] pageerror: ${e.message}`));
  await page.goto(link.href);
  await page.fill("input", name);
  await page.click("text=Tap to join");
  return page;
}
const video = (p) => p.evaluate(() => {
  const v = document.querySelector("video");
  return { t: v.currentTime, paused: v.paused, muted: v.muted, wall: performance.timeOrigin + performance.now() };
});
const text = (p, sel) => p.locator(sel).allInnerTexts();

// --- joining ---------------------------------------------------------------------
{
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(`${origin}/p/${pid}`);
  check("link without #k says the key is missing", (await p.textContent("h1"))?.includes("missing its key"));
  await p.goto(`${origin}/p/p_${"a".repeat(26)}#k=short`);
  check("malformed key is refused", (await p.textContent("h1"))?.includes("missing its key"));
  await ctx.close();
}

const a = await viewer("alice");
check("fragment is gone from the address bar", !a.url().includes("#") && !a.url().includes("k="), a.url());
const b = await viewer("bob");

const labels = await until(async () => {
  const l = await text(a, "aside li .label");
  return l.length === 3 && l;
});
check("queue decrypted, in order", JSON.stringify(labels) === JSON.stringify(["S01E03", "S01E04", "Long Movie"]), JSON.stringify(labels));
const groups = await text(a, "aside h3");
check("queue grouped by group", JSON.stringify(groups) === JSON.stringify(["Show, S1", "Movies"]), JSON.stringify(groups));
check("current item marked", (await text(a, "aside li.current .label"))[0] === "S01E03");
const roster = await until(async () => {
  const r = await text(b, ".roster li");
  return r.length === 2 && r;
});
check("roster shows both viewers", JSON.stringify(roster) === JSON.stringify(["alice", "bob"]), JSON.stringify(roster));
check("tap to join unmuted the video", !(await video(a)).muted);

// --- ciphertext only on the relay -------------------------------------------------
let firstIid, lastIid;
{
  const iids = await a.evaluate(async (pid) => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/p/${pid}/ws`);
    return new Promise((res) => {
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", name: "probe" }));
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "welcome") {
          ws.close(1000);
          res(m.queue.map((i) => ({ iid: i.iid, meta: i.meta })));
        }
      };
    });
  }, pid);
  firstIid = iids[0].iid;
  lastIid = iids[2].iid;
  const metaPlain = iids.some((i) => /S01E0|Movie|Show/.test(i.meta) || /S01E0|Movie|Show/.test(Buffer.from(i.meta, "base64url").toString("latin1")));
  check("queue metadata on the relay is ciphertext", !metaPlain);
  const sub = await (await fetch(`${origin}/v1/p/${pid}/i/${iids[0].iid}/sub_eng.vtt.enc`)).text();
  const subBytes = Buffer.from(sub.trim(), "base64url").toString("latin1");
  check("subtitles on the relay are ciphertext", sub.length > 100 && !sub.includes("WEBVTT") && !subBytes.includes("WEBVTT") && !subBytes.includes("line 1"));
  const seg = Buffer.from(await (await fetch(`${origin}/v1/p/${pid}/i/${iids[0].iid}/seg_000000.ts`)).arrayBuffer());
  check("segments on the relay are ciphertext", seg.length > 1000 && !(seg[0] === 0x47 && seg[188] === 0x47));
}

// --- play, sync, subtitles --------------------------------------------------------
await a.click("button.play");
await until(async () => !(await video(b)).paused && (await video(b)).t > 1);
await sleep(3000);
async function gap() {
  const [x, y] = await Promise.all([video(a), video(b)]);
  return Math.abs(x.t - (y.t + (y.paused ? 0 : (x.wall - y.wall) / 1000)));
}
let worst = 0;
for (let i = 0; i < 8; i++, await sleep(500)) worst = Math.max(worst, await gap());
check("both viewers play within 0.5 s", worst < 0.5, `worst ${(worst * 1000).toFixed(0)} ms`);

await a.selectOption("select", "eng");
const cue = await until(() => a.evaluate(() => {
  const t = [...document.querySelector("video").textTracks].find((t) => t.language === "eng");
  return t && t.mode === "showing" && t.cues?.length > 0 && t.cues.length + ":" + t.cues[0].text;
}));
check("subtitles decrypted and showing", cue === "20:line 1", String(cue));
await sleep(600);
await shot(a, "playing");
check("subtitle choice remembered", (await a.evaluate(() => localStorage.getItem("wp:sub"))) === "eng");

// --- local volume ----------------------------------------------------------------
const setRange = (p, sel, x) => p.evaluate(([sel, x]) => {
  const el = document.querySelector(sel);
  el.value = String(x);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}, [sel, x]);
await setRange(a, "input[aria-label=volume]", 0.3);
const readVol = () => a.evaluate(() => ({ v: document.querySelector("video").volume, m: document.querySelector("video").muted, s: localStorage.getItem("wp:volume") }));
let vol = await until(async () => { const r = await readVol(); return Math.abs(r.v - 0.3) < 0.01 && r; }, 3000) || await readVol();
check("volume slider sets this viewer's volume", Math.abs(vol.v - 0.3) < 0.01 && !vol.m && vol.s === "0.3", JSON.stringify(vol));
check("volume is local: the other viewer is untouched", Math.abs((await b.evaluate(() => document.querySelector("video").volume)) - 1) < 0.01);
await a.click("button[aria-label=mute]");
check("mute button mutes", !!(await until(() => a.evaluate(() => document.querySelector("video").muted), 3000)));

// --- subtitle style -----------------------------------------------------------------
await a.click("button[aria-label='subtitle style']");
check("subtitle style panel opens", await a.locator(".subpanel").isVisible());
await setRange(a, "input[aria-label='subtitle size']", 150);
await a.click(".subpanel button[aria-label=yellow]");
await a.check("input[aria-label='set subtitle height']");
await setRange(a, "input[aria-label='subtitle height']", 20);
const styled = await until(() => a.evaluate(() => {
  const css = [...document.querySelectorAll("style")].map((s) => s.textContent).join("");
  const t = [...document.querySelector("video").textTracks].find((t) => t.language === "eng");
  const c = t?.cues?.[0];
  return css.includes("font-size: 150%") && css.includes("#ffe14d") && c && c.line === 80 && !c.snapToLines &&
    { saved: JSON.parse(localStorage.getItem("wp:substyle")) };
}));
check("size, colour and height apply to the cues", !!styled, JSON.stringify(styled));
await sleep(1200);
await shot(a, "subs-styled");
await a.click(".subpanel button:has-text('Done')");

// --- reload keeps the key; name remembered ----------------------------------------
await a.reload();
check("reload works without the fragment", (await a.textContent("button.big"))?.includes("Tap to join"));
check("name remembered", (await a.inputValue("input")) === "alice");
await a.click("text=Tap to join");
await until(async () => !(await video(a)).paused && (await video(a)).t > 1);
await sleep(2500);
const after = await a.evaluate(() => ({ v: document.querySelector("video").volume, m: document.querySelector("video").muted,
  css: [...document.querySelectorAll("style")].map((s) => s.textContent).join("") }));
check("volume, mute and subtitle style survive a reload", Math.abs(after.v - 0.3) < 0.01 && after.m && after.css.includes("font-size: 150%"), JSON.stringify({ v: after.v, m: after.m }));
await a.click("button[aria-label=unmute]");
const rosterAfterReload = await until(async () => {
  const r = await text(b, ".roster li");
  return r.length === 2 && r;
});
check("a reload leaves no duplicate in the roster", !!rosterAfterReload, JSON.stringify(await text(b, ".roster li")));
check("rejoined viewer is back in sync", (await gap()) < 0.5, `${((await gap()) * 1000).toFixed(0)} ms`);

// --- seek bar ---------------------------------------------------------------------
const setSeek = (p, x) => p.evaluate((x) => {
  const el = document.querySelector("input.seek");
  el.value = String(x);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}, x);
await setSeek(b, 30);
await until(async () => Math.abs((await video(a)).t - 30) < 2);
await sleep(1500);
check("seek bar seek reaches both viewers", Math.abs((await video(a)).t - 31.5) < 1.5 && (await gap()) < 0.5, `a at ${(await video(a)).t.toFixed(1)}`);

// --- countdown and cancel ---------------------------------------------------------
const upnext = await until(() => b.locator(".upnext").innerText(), 20000);
await shot(b, "countdown");
check("item end shows the up-next countdown", /Up next: S01E04\s+[1-5]/.test(upnext ?? ""), JSON.stringify(upnext));
await b.click(".upnext button");
await sleep(800);
const [ca, cb] = [await video(a), await video(b)];
check("cancel pauses everyone on the next item", ca.paused && cb.paused && (await a.locator(".upnext").count()) === 0 &&
  (await text(a, "aside li.current .label"))[0] === "S01E04");
const leftover = await b.evaluate(() => [...document.querySelector("video").textTracks].map((t) => `${t.language}:${t.mode}`));
check("previous item's subtitles are gone on an item without any", leftover.length === 0, JSON.stringify(leftover));
await a.click("button.play");
await until(async () => !(await video(b)).paused && (await video(b)).t > 1);
await sleep(2000);
check("next item plays in sync after cancel + play", (await gap()) < 0.5);

// --- partial upload: seek bar clamp and nack ----------------------------------------
await a.click("button[title=next]");
await until(async () => (await text(b, "aside li.current .label"))[0] === "Long Movie");
const allowed = Number(await until(async () => {
  const v = await b.getAttribute("input.seek", "data-allowed");
  return Number(v) > 0 && v;
}, 30000));
check("seek bar limit is short of the movie's length while it uploads", allowed > 0 && allowed < 380, `allowed ${allowed.toFixed(1)} s of 400`);
await setSeek(b, 399);
const val = Number(await b.inputValue("input.seek"));
check("seek bar refuses to go past the limit", val <= allowed + 0.1, `value ${val}`);
const nackSeen = await b.evaluate(() => new Promise((res) => {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${location.pathname.replace("/p/", "/v1/p/")}/ws`);
  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", name: "probe" }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "welcome") ws.send(JSON.stringify({ type: "cmd", seq: m.state.seq, op: "seek", pos: 399 }));
    if (m.type === "nack") {
      ws.close(1000);
      res(m);
    }
  };
}));
check("relay nacks a seek past the buffer", nackSeen.reason === "unbuffered" && nackSeen.max < 399, JSON.stringify(nackSeen));

// --- ended --------------------------------------------------------------------------
const before = (await fetch(`${origin}/v1/p/${pid}/i/${lastIid}/index.m3u8`)).status;
check("movie playlist present before end", before === 200);
await fetch(`${origin}/v1/p/${pid}/end`, { method: "POST", headers: { Authorization: `Bearer ${apiKey}` } });
const endedText = await until(() => a.locator(".overlay").innerText());
check("ending the party tells viewers", endedText?.includes("This party has ended"), JSON.stringify(endedText));
const left = await Promise.all(["index.m3u8", "seg_000000.ts"].map(async (f) => (await fetch(`${origin}/v1/p/${pid}/i/${lastIid}/${f}`)).status));
check("party objects gone after end", left.every((s) => s === 404), JSON.stringify(left));

await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall app checks passed");
process.exit(failed ? 1 : 0);
