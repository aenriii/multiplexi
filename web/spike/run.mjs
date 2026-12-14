// Milestone 1 spike runner: encode a test clip with a partykey: keyinfo in
// fMP4 and MPEG-TS, then check headless Chrome plays it via the custom loader.
// Needs ffmpeg on PATH (nix develop) and Google Chrome.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { createServer as createHttpServer } from "node:http";
import { createDecipheriv } from "node:crypto";
import { chromium } from "playwright-core";

const here = new URL(".", import.meta.url).pathname;
const out = join(here, "out");
const vectors = JSON.parse(readFileSync(join(here, "../../tools/vectors.json"), "utf8"));
const { pid, k, items } = vectors.hkdf[0];
const { iid, key_hex } = items[0];

const ff = (...args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const source = join(out, "source.mp4");
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24", "-f", "lavfi", "-i", "sine=frequency=440",
  "-t", "40", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "48",
  "-c:a", "aac", "-b:a", "128k", source);

// Key file and keyinfo exactly as the plugin writes them: URI line + key path, no IV line.
const keyDir = mkdtempSync(join(tmpdir(), "wp-spike-"));
chmodSync(keyDir, 0o700);
const keyPath = join(keyDir, "item.key");
writeFileSync(keyPath, Buffer.from(key_hex, "hex"), { mode: 0o600 });
const keyinfo = join(keyDir, "keyinfo");
writeFileSync(keyinfo, `partykey:${iid}\n${keyPath}\n`, { mode: 0o600 });

const encode = (dir, segArgs) => {
  mkdirSync(dir);
  // Relative segment names + cwd, standing in for the relay URLs.
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", source,
    "-map", "0:v:0", "-map", "0:a:0", "-c", "copy",
    "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "event", ...segArgs,
    // Without periodic_rekey ffmpeg reuses IV=0 for every segment; with it, IV = sequence number.
    "-hls_flags", "periodic_rekey",
    "-hls_key_info_file", keyinfo, "index.m3u8"], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
};
const checks = [];
try {
  // fMP4 is the spec's first choice; ffmpeg 9.0 rejects encryption with it.
  let fmp4 = true;
  try {
    encode(join(out, "fmp4"), ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", "seg_%06d.m4s"]);
  } catch (e) {
    fmp4 = false;
    console.log(`fmp4 + AES-128 rejected by ffmpeg: ${String(e.stderr).trim().split("\n")[0]}`);
  }
  console.log(`fmp4 encrypted: ${fmp4 ? "supported by this ffmpeg" : "UNSUPPORTED, using mpegts"}`);
  encode(join(out, "ts"), ["-hls_segment_type", "mpegts", "-hls_segment_filename", "seg_%06d.ts"]);
} finally {
  rmSync(keyDir, { recursive: true, force: true });
}

// Ciphertext check: an encrypted segment must not look like MP4 boxes or TS packets.
const segs = readdirSync(join(out, "ts")).filter((f) => f.endsWith(".ts"));
checks.push(["every ts segment is ciphertext (no 0x47 sync bytes)", segs.every((f) => {
  const b = readFileSync(join(out, "ts", f));
  return !(b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47);
})]);
// IV check: each segment must decrypt to valid TS with IV = its sequence number, and IVs must be distinct.
const playlist = readFileSync(join(out, "ts", "index.m3u8"), "utf8");
const ivs = [...playlist.matchAll(/IV=0x([0-9a-f]{32})/gi)].map((m) => m[1]);
checks.push(["one EXT-X-KEY per segment, IV = sequence number",
  ivs.length === segs.length && ivs.every((iv, i) => BigInt("0x" + iv) === BigInt(i))]);
checks.push(["each segment decrypts to TS with its IV", segs.every((f, i) => {
  const d = createDecipheriv("aes-128-cbc", Buffer.from(key_hex, "hex"), Buffer.from(ivs[i] ?? "", "hex"));
  const p = Buffer.concat([d.update(readFileSync(join(out, "ts", f))), d.final()]);
  return p.length % 188 === 0 && [...Array(p.length / 188).keys()].every((n) => p[n * 188] === 0x47);
})]);
console.log("ts playlist:\n" + readFileSync(join(out, "ts", "index.m3u8"), "utf8").split("\n").slice(0, 8).join("\n"));

const media = createHttpServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "");
  if (name.includes("..")) return res.writeHead(400).end();
  try {
    const body = readFileSync(join(out, name));
    res.writeHead(200, { "Access-Control-Allow-Origin": "*",
      "Content-Type": name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t" }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(5200);
const server = await createServer({ root: join(here, ".."), server: { port: 5199, strictPort: true }, logLevel: "warn" });
await server.listen();
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? execFileSync("which", ["google-chrome"]).toString().trim(), headless: true,
  args: ["--autoplay-policy=no-user-gesture-required"] });

async function play(variant, key) {
  const page = await browser.newPage();
  const qs = new URLSearchParams({ src: `http://localhost:5200/${variant}/index.m3u8`, pid, k, key });
  await page.goto(`http://localhost:5199/spike/index.html?${qs}`);
  const deadline = Date.now() + 30000;
  let r;
  while (Date.now() < deadline) {
    r = await page.evaluate(() => ({ t: document.querySelector("video").currentTime, ...window.__spike }));
    if (r.t > 14 || r.fatal) break;
    await page.waitForTimeout(250);
  }
  await page.close();
  return r;
}

for (const variant of ["ts"]) {
  const ok = await play(variant, "party");
  console.log(`${variant}/party:`, JSON.stringify(ok));
  checks.push([`${variant}: plays >14 s (4 segments) via partykey loader`, ok.t > 14 && !ok.fatal && ok.keyRequests.includes(iid)]);
  const none = await play(variant, "none");
  console.log(`${variant}/none:`, JSON.stringify(none));
  checks.push([`${variant}: default loader cannot play`, none.t < 1]);
  const wrong = await play(variant, "wrong");
  console.log(`${variant}/wrong:`, JSON.stringify(wrong));
  checks.push([`${variant}: wrong key cannot play`, wrong.t < 1]);
}

await browser.close();
await server.close();
media.close();

let failed = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
  if (!pass) failed++;
}
process.exit(failed ? 1 : 0);
