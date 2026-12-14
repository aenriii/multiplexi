"""Drives the milestone 5 end-to-end test against a real Jellyfin and relay (see run.sh)."""

import argparse
import importlib.util
import json
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("multiplexi", ROOT / "tools" / "multiplexi.py")
wp = importlib.util.module_from_spec(spec)
sys.modules["multiplexi"] = wp
spec.loader.exec_module(wp)

PLUGIN_ID = "5f0f7160-c54e-4c61-818a-d788d4b836c6"
AUTH = 'MediaBrowser Client="wp-e2e", Device="e2e", DeviceId="wp-e2e", Version="1.0"'
failed = 0


def check(name, ok, detail=""):
    global failed
    if not ok:
        failed += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""), flush=True)


class Http:
    def __init__(self, base, token=None, bearer=None):
        self.base, self.token, self.bearer = base, token, bearer

    def call(self, method, path, body=None, ok=(200, 204)):
        req = urllib.request.Request(self.base + path, method=method,
                                     data=None if body is None else json.dumps(body).encode())
        if body is not None:
            req.add_header("Content-Type", "application/json")
        if self.token is not None:
            req.add_header("Authorization", AUTH + (f', Token="{self.token}"' if self.token else ""))
        if self.bearer:
            req.add_header("Authorization", f"Bearer {self.bearer}")
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                status, data = r.status, r.read()
        except urllib.error.HTTPError as e:
            status, data = e.code, e.read()
        if ok and status not in ok:
            raise RuntimeError(f"{method} {path} -> {status}: {data[:300]!r}")
        return status, (json.loads(data) if data and data.strip()[:1] in (b"{", b"[") else data)


def until(fn, timeout=120, every=1.0):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(every)
    return fn()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jellyfin")
    ap.add_argument("--relay")
    ap.add_argument("--api-key")
    ap.add_argument("--media")
    ap.add_argument("--data")
    a = ap.parse_args()

    # --- first-run wizard and login ----------------------------------------------------
    anon = Http(a.jellyfin, token="")
    anon.call("POST", "/Startup/Configuration", {"UICulture": "en-US", "MetadataCountryCode": "US", "PreferredMetadataLanguage": "en"})
    anon.call("GET", "/Startup/User")
    anon.call("POST", "/Startup/User", {"Name": "admin", "Password": "e2e-password"})
    anon.call("POST", "/Startup/Complete")
    _, login = anon.call("POST", "/Users/AuthenticateByName", {"Username": "admin", "Pw": "e2e-password"})
    jf = Http(a.jellyfin, token=login["AccessToken"])
    user_id = login["User"]["Id"]

    _, plugins = jf.call("GET", "/Plugins")
    mine = [p for p in plugins if p["Id"].replace("-", "") == PLUGIN_ID.replace("-", "")]
    check("plugin loaded by Jellyfin 12.2", bool(mine) and mine[0]["Status"] == "Active", json.dumps(mine and mine[0]["Status"]))

    # --- admin-only endpoints ------------------------------------------------------------
    status, _ = anon.call("GET", "/WatchParty", ok=None)
    check("endpoints refuse anonymous callers", status == 401, str(status))

    # --- settings ---------------------------------------------------------------------
    _, cfg = jf.call("GET", f"/Plugins/{PLUGIN_ID}/Configuration")
    cfg.update({"RelayUrl": a.relay, "HostApiKey": a.api_key})
    jf.call("POST", f"/Plugins/{PLUGIN_ID}/Configuration", cfg)

    # --- libraries --------------------------------------------------------------------
    for name, kind, path in (("Shows", "tvshows", "Shows"), ("Movies", "movies", "Movies")):
        jf.call("POST", f"/Library/VirtualFolders?name={name}&collectionType={kind}&refreshLibrary=false",
                {"LibraryOptions": {"PathInfos": [{"Path": f"{a.media}/{path}"}], "EnableRealtimeMonitor": False,
                                    "MetadataSavers": [], "EnableInternetProviders": False,
                                    # No online metadata: names come from the files, so the test is deterministic offline.
                                    "TypeOptions": [{"Type": t, "MetadataFetchers": [], "ImageFetchers": []}
                                                    for t in ("Series", "Season", "Episode", "Movie")]}})
    jf.call("POST", "/Library/Refresh")

    def items(kind):
        _, r = jf.call("GET", f"/Items?userId={user_id}&Recursive=true&IncludeItemTypes={kind}&Fields=Path,MediaStreams")
        return r["Items"]

    eps = until(lambda: len(e := [x for x in items("Episode") if x.get("RunTimeTicks")]) == 5 and e, 180)
    movies = until(lambda: len(m := [x for x in items("Movie") if x.get("RunTimeTicks")]) == 2 and m, 60)
    check("library scanned", bool(eps) and bool(movies), f"{len(eps or [])} episodes, {len(movies or [])} movies")
    by_file = {Path(x["Path"]).stem: x for x in (eps or []) + (movies or [])}
    seasons = items("Season")

    # --- create a party ------------------------------------------------------------------
    _, party = jf.call("POST", "/WatchParty", {"ends_at": int(time.time() * 1000) + 3600_000})
    pid, join = party["pid"], party["join_url"]
    k = wp.b64u_decode(join.split("#k=")[1])
    relay = Http(a.relay, bearer=a.api_key)
    check("party created and registered on the relay", relay.call("GET", f"/v1/p/{pid}")[0] == 200 and join.startswith(f"{a.relay}/p/{pid}#k="))
    store = Path(a.data) / "data" / "watchparty"  # Jellyfin's DataPath is {datadir}/data
    key_file = store / f"{pid}.key"
    check("K stored with mode 600", key_file.exists() and oct(key_file.stat().st_mode & 0o777) == "0o600",
          oct(key_file.stat().st_mode & 0o777) if key_file.exists() else "missing")

    # --- queue: movie, episode + next 3 (across a season), movie --------------------------------
    _, q = jf.call("POST", f"/WatchParty/{pid}/Queue", {
        "items": [{"item_id": by_file["Movie A (2001)"]["Id"]},
                  {"item_id": by_file["Show S01E02"]["Id"], "then_next": 3},
                  {"item_id": by_file["Movie B (2002)"]["Id"]}],
        "audio_lang": "jpn", "sub_langs": ["eng"], "mode": "auto"})
    iids = q["iids"]
    _, st = relay.call("GET", f"/v1/p/{pid}")
    check("relay queue holds 6 items in request order", [i["iid"] for i in st["items"]] == iids and len(iids) == 6, f"{len(st['items'])} items")
    _, details = jf.call("GET", f"/WatchParty/{pid}")
    labels = [i["label"] for i in details["items"]]
    want = ["Movie A (2001)", "S01E02 · Show S01E02", "S01E03 · Show S01E03", "S02E01 · Show S02E01", "S02E02 · Show S02E02", "Movie B (2002)"]
    check("then_next crossed into season 2", labels == want, json.dumps(labels, ensure_ascii=False))
    check("track choice by language, not index",
          [i["audio_lang"] for i in details["items"]] == ["jpn"] * 6 and details["items"][2]["mode"] == "copy", json.dumps([i["audio_lang"] for i in details["items"]]))
    check("subtitles found only where they exist", [i["subs"] for i in details["items"]] == [[], ["eng"], [], [], [], []])

    # Queue metadata on the relay decrypts to what the plugin built; it is ciphertext there.
    mk = wp.meta_key(k, pid)
    import websocket_probe  # noqa: E402  (tiny helper below)
    welcome = websocket_probe.welcome(a.relay, pid)
    metas = [json.loads(wp.open_blob(mk, i["meta"])) for i in welcome["queue"]]
    check("queue metadata decrypts with the meta key", metas[1]["group"] == "Show, S1" and metas[1]["label"].startswith("S01E02") and metas[1].get("subs") == ["eng"],
          json.dumps(metas[1]))
    check("queue metadata is ciphertext on the relay", not any("Show" in i["meta"] or "Movie" in i["meta"] for i in welcome["queue"]))

    # A season adds its episodes.
    s2 = next(s for s in seasons if s.get("IndexNumber") == 2)
    _, q2 = jf.call("POST", f"/WatchParty/{pid}/Queue", {"items": [{"item_id": s2["Id"]}]})
    check("a season adds its episodes in order", len(q2["iids"]) == 2)
    for iid in q2["iids"]:
        jf.call("DELETE", f"/WatchParty/{pid}/Queue/{iid}")
    check("removing items updates the relay queue", len(relay.call("GET", f"/v1/p/{pid}")[1]["items"]) == 6)

    # --- uploads: prefire window --------------------------------------------------------------
    def plugin_items():
        return jf.call("GET", f"/WatchParty/{pid}")[1]["items"]

    worst_window = 0
    end = time.time() + 120
    while time.time() < end:
        its = plugin_items()
        busy = [n for n, i in enumerate(its) if i["state"] in ("running", "done") or i["bytes"] > 0]
        worst_window = max(worst_window, max(busy, default=-1))
        if all(i["state"] == "done" for i in its[:3]):
            break
        time.sleep(0.5)
    its = plugin_items()
    check("current + 2 uploaded", all(i["state"] == "done" and i["complete"] for i in its[:3]), json.dumps([i["state"] for i in its]))
    time.sleep(3)
    its = plugin_items()
    check("nothing past the prefire window uploaded", worst_window <= 2 and all(i["state"] == "queued" and i["bytes"] == 0 for i in its[3:]),
          f"furthest busy index {worst_window}")

    # --- what landed on the relay ----------------------------------------------------------------
    def fetch(iid, f):
        with urllib.request.urlopen(f"{a.relay}/v1/p/{pid}/i/{iid}/{f}") as r:
            return r.read()

    def decrypted_audio_lang(iid):
        seg = fetch(iid, "seg_000000.ts")
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        dec = Cipher(algorithms.AES(wp.item_key(k, pid, iid)), modes.CBC(bytes(16))).decryptor()
        plain = dec.update(seg) + dec.finalize()
        plain = plain[: -plain[-1]]
        with tempfile.NamedTemporaryFile(suffix=".ts") as f:
            f.write(plain)
            f.flush()
            out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream_tags=language",
                                  "-of", "csv=p=0", f.name], capture_output=True, text=True).stdout.split()
        return out

    seg = fetch(iids[1], "seg_000000.ts")
    check("segments are ciphertext", not (seg[0] == 0x47 and seg[188] == 0x47))
    # S01E02 has jpn second, S01E03 has jpn first: both must carry only jpn.
    l2, l3 = decrypted_audio_lang(iids[1]), decrypted_audio_lang(iids[2])
    check("both episodes uploaded the jpn track despite different stream order", l2 == ["jpn"] and l3 == ["jpn"], f"{l2} {l3}")
    sub = fetch(iids[1], "sub_eng.vtt.enc").decode()
    vtt = wp.open_blob(mk, sub.strip()).decode()
    check("subtitles uploaded encrypted and decrypt to WebVTT", "WEBVTT" not in sub and vtt.startswith("WEBVTT") and "hello 1" in vtt)
    pl = fetch(iids[0], "index.m3u8").decode()
    check("playlist uses partykey and per-segment IVs", f'URI="partykey:{iids[0]}"' in pl and "IV=0x00000000000000000000000000000001" in pl and "#EXT-X-ENDLIST" in pl)

    # --- moving on uploads the next window ----------------------------------------------------------
    websocket_probe.command(a.relay, pid, "next")
    websocket_probe.command(a.relay, pid, "next")
    ok = until(lambda: plugin_items()[3]["state"] == "done" and plugin_items()[4]["state"] == "done", 120)
    check("advancing the party uploads the next items", bool(ok), json.dumps([i["state"] for i in plugin_items()]))

    # --- end -------------------------------------------------------------------------------------------
    jf.call("POST", f"/WatchParty/{pid}/End")
    check("relay forgets the party", relay.call("GET", f"/v1/p/{pid}", ok=None)[0] == 404)
    check("plugin deleted K", not key_file.exists() and not (store / f"{pid}.json").exists() and store.is_dir(), str(sorted(x.name for x in store.iterdir())))
    _, objs = Http(a.relay).call("GET", "/cdn-cgi/local/explorer/api/r2/buckets/watchparty/objects")
    left = [o["key"] for o in objs["result"] if o["key"].startswith(pid)]
    check("all R2 objects deleted", not left, f"{len(left)} left")
    check("party gone from the plugin's list", all(p["pid"] != pid for p in jf.call("GET", "/WatchParty")[1]))

    print("\nall plugin checks passed" if not failed else f"\n{failed} check(s) failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
