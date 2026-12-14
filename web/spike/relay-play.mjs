// Plays every item of a party from a running relay (wrangler dev) in headless
// Chrome via the spike page. Usage: node spike/relay-play.mjs JOIN_LINK IID...
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const [link, ...iids] = process.argv.slice(2);
const url = new URL(link);
const pid = url.pathname.split("/")[2];
const k = new URLSearchParams(url.hash.slice(1)).get("k");

const server = await createServer({
  root: join(new URL(".", import.meta.url).pathname, ".."),
  server: { port: 5198, strictPort: true, proxy: { "/v1": url.origin } },
  logLevel: "warn",
});
await server.listen();
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? execFileSync("which", ["google-chrome"]).toString().trim(),
  args: ["--autoplay-policy=no-user-gesture-required"],
});
let failed = 0;
for (const iid of iids) {
  const page = await browser.newPage();
  const qs = new URLSearchParams({ src: `/v1/p/${pid}/i/${iid}/index.m3u8`, pid, k, key: "party" });
  await page.goto(`http://localhost:5198/spike/index.html?${qs}`);
  let r;
  for (const end = Date.now() + 40000; Date.now() < end; ) {
    r = await page.evaluate(() => ({ t: document.querySelector("video").currentTime, ended: document.querySelector("video").ended, ...window.__spike }));
    if (r.ended || r.fatal) break;
    await page.waitForTimeout(500);
  }
  const ok = r.ended && !r.fatal && r.t > 29;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${iid} played to ${r.t.toFixed(1)} s, ended=${r.ended}, errors=${JSON.stringify(r.errors)}`);
  await page.close();
}
await browser.close();
await server.close();
process.exit(failed ? 1 : 0);
