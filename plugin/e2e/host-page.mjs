// Milestone 6: drives the Watch Party host page inside the real Jellyfin
// dashboard (run by run.sh after drive.py has set the server up).
// Usage: node host-page.mjs JELLYFIN_URL RELAY_URL
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const [jf, relay] = process.argv.slice(2);
const shots = process.env.SHOTS;
const AUTH = 'MediaBrowser Client="wp-e2e", Device="e2e", DeviceId="wp-e2e-ui", Version="1.0"';

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    try { if ((v = await fn())) return v; } catch {}
    await sleep(300);
  }
  return v;
}

const login = await (await fetch(`${jf}/Users/AuthenticateByName`, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: AUTH },
  body: JSON.stringify({ Username: "admin", Pw: "e2e-password" }),
})).json();
const info = await (await fetch(`${jf}/System/Info/Public`)).json();
const token = login.AccessToken;
const api = async (path, init = {}) => {
  const r = await fetch(`${jf}/${path}`, { ...init, headers: { Authorization: `${AUTH}, Token="${token}"`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  return r.status === 204 ? null : r.json();
};

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? execFileSync("which", ["google-chrome"]).toString().trim() });
const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
// Sign in the way jellyfin-web remembers a login.
await ctx.addInitScript(([server, user, token, url]) => {
  localStorage.setItem("jellyfin_credentials", JSON.stringify({
    Servers: [{ Id: server, Name: "e2e", ManualAddress: url, LocalAddress: url, UserId: user, AccessToken: token, DateLastAccessed: Date.now(), LastConnectionMode: 2 }],
  }));
}, [info.Id, login.User.Id, token, jf]);
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log(`  pageerror: ${e.message}`));
page.on("dialog", (d) => d.accept());

await page.goto(`${jf}/web/#/configurationpage?name=WatchPartyHost`);
const host = page.locator("#WatchPartyHostPage");
check("host page opens in the dashboard", await until(() => host.isVisible()));
const shot = (name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

// The dashboard menu links to it.
await page.goto(`${jf}/web/#/dashboard`);
const menu = await until(() => page.locator("a[href*='WatchPartyHost']").first().isVisible(), 15000);
check("dashboard menu links to the host page", !!menu);
await page.goto(`${jf}/web/#/configurationpage?name=WatchPartyHost`);
await until(() => host.isVisible());

// --- create --------------------------------------------------------------------------
await page.fill("#wpHours", "2");
await page.click("#wpCreate");
const link = await until(async () => {
  const v = await page.inputValue("#wpLink");
  return v.includes("#k=") && v;
});
check("create shows the join link", !!link && link.startsWith(`${relay}/p/p_`), link || "");
const pid = link.split("/p/")[1].split("#")[0];
const relayStatus = await fetch(`${relay}/v1/p/${pid}`, { headers: { Authorization: "Bearer plugin-e2e-key" } });
check("party exists on the relay", relayStatus.status === 200);

await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: jf });
await page.click("#wpCopy");
const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
check("copy puts the link on the clipboard", copied === link || (await page.textContent("#wpCopy")) === "Copied", copied ? "clipboard" : "button");

// --- search and add -------------------------------------------------------------------
await page.fill("#wpAudio", "jpn");
await page.fill("#wpSubs", "eng");
await page.fill("#wpSearch", "Movie A");
const movieRow = page.locator("#wpResults li", { hasText: "Movie A (2001)" });
await until(() => movieRow.isVisible());
await movieRow.locator("button", { hasText: "Add" }).click();
await until(async () => (await page.locator("#wpQueue li").count()) === 1);

await page.fill("#wpSearch", "Show");
const series = page.locator("#wpResults li", { hasText: "series" }).first();
await until(() => series.isVisible());
await series.locator("button", { hasText: "Episodes" }).click();
const ep = page.locator("#wpResults li", { hasText: "S01E02" });
await until(() => ep.isVisible());
check("browsing a series lists seasons and episodes", (await page.locator("#wpResults li", { hasText: "whole season" }).count()) === 2);
await ep.locator("input[aria-label='then next']").fill("2");
await ep.locator("button", { hasText: "Add" }).click();
await until(async () => (await page.locator("#wpQueue li").count()) === 4);

const labels = async () => (await page.locator("#wpQueue li .wp-grow > div:first-child").allInnerTexts());
let q = await labels();
check("episode + next 2 crosses into season 2", JSON.stringify(q) === JSON.stringify(["Movies — Movie A (2001)", "Show, S1 — S01E02 · Show S01E02", "Show, S1 — S01E03 · Show S01E03", "Show, S2 — S02E01 · Show S02E01"]), JSON.stringify(q));
const info2 = await page.locator("#wpQueue li .wp-muted").first().innerText();
check("queue shows mode and audio language", /copy · audio jpn/.test(info2), info2);

// --- progress -------------------------------------------------------------------------
const progressed = await until(async () => {
  const states = await page.locator("#wpQueue .wp-state").allInnerTexts();
  return states.slice(0, 3).every((s) => s === "done") && states;
}, 90000);
check("job state and upload progress shown", !!progressed, JSON.stringify(await page.locator("#wpQueue .wp-state").allInnerTexts()));
const width = await page.locator("#wpQueue .wp-bar > div").first().getAttribute("style");
check("progress bar reaches 100%", width?.includes("100.0%"), width ?? "");
check("party picker shows the item count", /· 4 items ·/.test(await page.locator("#wpParty option:checked").innerText()));
check("current item marked", (await page.locator("#wpQueue li").first().locator(".wp-current").first().innerText()) === "▶");
check("relay storage shown", /Relay storage: \d+\.\d\d GB of 8\.00 GB/.test(await page.innerText("#wpUsage")));
await shot("host-page");

// --- reorder and remove ---------------------------------------------------------------------
await page.locator("#wpQueue li").nth(3).locator("[aria-label='move up']").click();
await until(async () => (await labels())[2].includes("S02E01"));
q = await labels();
const relayOrder = (await (await fetch(`${relay}/v1/p/${pid}`, { headers: { Authorization: "Bearer plugin-e2e-key" } })).json()).items.map((i) => i.iid);
const pluginOrder = (await api(`WatchParty/${pid}`)).items.map((i) => i.iid);
check("move up reorders here and on the relay", q[2].includes("S02E01") && JSON.stringify(relayOrder) === JSON.stringify(pluginOrder), JSON.stringify(q));
await page.locator("#wpQueue li").nth(3).locator("[aria-label='remove']").click();
await until(async () => (await page.locator("#wpQueue li").count()) === 3);
const relayCount = (await (await fetch(`${relay}/v1/p/${pid}`, { headers: { Authorization: "Bearer plugin-e2e-key" } })).json()).items.length;
check("remove drops the item here and on the relay", relayCount === 3, `${relayCount} on relay`);

// --- errors are shown, not swallowed ------------------------------------------------------------
await page.fill("#wpBurn", "7");
await page.fill("#wpSearch", "Movie B");
const movieB = page.locator("#wpResults li", { hasText: "Movie B" });
await until(() => movieB.isVisible());
await movieB.locator("button", { hasText: "Add" }).click();
const err = await until(async () => (await page.locator("#wpError").isVisible()) && page.innerText("#wpError"));
check("a bad request shows the server's reason", /no subtitle stream 7/.test(err || ""), err || "");
await page.fill("#wpBurn", "");

// --- end ----------------------------------------------------------------------------------------
await page.click("#wpEnd");
await until(async () => (await page.locator("#wpParty1").isHidden()));
const gone = await fetch(`${relay}/v1/p/${pid}`, { headers: { Authorization: "Bearer plugin-e2e-key" } });
check("end party ends it on the relay and hides the controls", gone.status === 404 && (await page.locator("#wpParty1").isHidden()));
check("party gone from the picker", !(await page.locator("#wpParty option").allInnerTexts()).some((t) => t.startsWith(pid.slice(0, 10))));

await browser.close();
console.log(failed ? `\n${failed} host page check(s) failed` : "\nall host page checks passed");
process.exit(failed ? 1 : 0);
