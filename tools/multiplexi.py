#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["cryptography"]
# ///
"""multiplexi: host a watch party from local video files, no Jellyfin needed.

Talks to the relay exactly as the Jellyfin plugin does. See CLAUDE.md,
"Standalone host tool". Config: $XDG_CONFIG_DIRS/multiplexi/config.toml, then
$XDG_CONFIG_HOME/multiplexi/config.toml, then MULTIPLEXI_* environment
variables, then flags; later wins. The HOST_API_KEY never reaches ffmpeg's arguments:
ffmpeg PUTs to a private upload proxy on 127.0.0.1, which adds the
Authorization header and forwards to the relay.
"""

from __future__ import annotations

import argparse
import base64
import http.server
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

APP = "multiplexi"
STATE_DIR = Path(os.environ.get("XDG_STATE_HOME") or "~/.local/state").expanduser() / APP

FILE_RE = re.compile(r"^(index\.m3u8|init\.mp4|seg_\d{1,6}\.(m4s|ts)|sub_[a-z]{2,3}\.vtt\.enc)$")
EPISODE_RE = re.compile(r"(?<![A-Za-z0-9])[Ss](\d{1,2})[ ._-]?[Ee](\d{1,3})(?!\d)")
MODES = ("auto", "copy", "audio", "transcode")
TEXT_SUB_CODECS = {"subrip", "ass", "ssa", "webvtt", "mov_text", "text"}
B32 = "abcdefghijklmnopqrstuvwxyz234567"

USER_AGENT = "multiplexi/0.1"
POLL_S = 10
MAX_ATTEMPTS = 2  # retry once from the start, then fail
QUEUE_LIMIT = 50


# --- crypto (must match tools/vectors.json) --------------------------------


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hkdf(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def item_key(k: bytes, pid: str, iid: str) -> bytes:
    return hkdf(k, pid.encode(), f"wp/v1/item/{iid}".encode(), 16)


def meta_key(k: bytes, pid: str) -> bytes:
    return hkdf(k, pid.encode(), b"wp/v1/meta", 32)


def seal(key: bytes, plaintext: bytes, nonce: bytes | None = None) -> str:
    nonce = nonce or secrets.token_bytes(12)
    return b64u(nonce + AESGCM(key).encrypt(nonce, plaintext, None))


def open_blob(key: bytes, blob: str) -> bytes:
    b = b64u_decode(blob)
    return AESGCM(key).decrypt(b[:12], b[12:], None)


def random_id(prefix: str, chars: int) -> str:
    return prefix + "".join(B32[secrets.randbelow(32)] for _ in range(chars))


# --- config -----------------------------------------------------------------


@dataclass
class Config:
    relay: str = ""
    api_key: str = ""
    upload_budget_mbps: float = 35
    prefire_readrate: float = 3
    prefire_ahead: int = 2
    # defaults for party/create/add; flags override them
    hours: float = 4
    autoadvance: bool = True
    audio_lang: str | None = None
    sub_langs: list[str] | None = None
    mode: str = "auto"


def config_paths(env: Any) -> list[Path]:
    """System config dirs (lowest first), then the user's; MULTIPLEXI_CONFIG replaces both."""
    if env.get("MULTIPLEXI_CONFIG"):
        return [Path(env["MULTIPLEXI_CONFIG"]).expanduser()]
    dirs = [d for d in (env.get("XDG_CONFIG_DIRS") or "/etc/xdg").split(":") if d]
    home = env.get("XDG_CONFIG_HOME") or "~/.config"
    return [Path(d).expanduser() / APP / "config.toml" for d in [*reversed(dirs), home]]


def read_key_file(path: str | Path) -> str:
    key = Path(path).expanduser().read_text().strip()
    if not key:
        raise SystemExit(f"API key file {path} is empty")
    return key


def load_config(args: argparse.Namespace, env: dict[str, str] | None = None, paths: list[Path] | None = None) -> Config:
    """Config files, then environment, then flags; later wins."""
    env = os.environ if env is None else env
    cfg = Config()
    if getattr(args, "config", None):
        paths = [Path(args.config).expanduser()]
        if not paths[0].is_file():
            raise SystemExit(f"no config file at {args.config}")
    for path in config_paths(env) if paths is None else paths:
        if not path.is_file():
            continue
        try:
            data = tomllib.loads(path.read_text())
        except tomllib.TOMLDecodeError as e:
            raise SystemExit(f"{path}: {e}")
        cfg.relay = data.get("relay_url", cfg.relay)
        if "api_key_file" in data:
            cfg.api_key = read_key_file(data["api_key_file"])
        cfg.api_key = data.get("api_key", cfg.api_key)
        for name in ("upload_budget_mbps", "prefire_readrate", "prefire_ahead", "hours", "autoadvance", "mode"):
            if name in data:
                setattr(cfg, name, type(getattr(cfg, name))(data[name]))
        if "audio_lang" in data:
            cfg.audio_lang = str(data["audio_lang"]) or None
        if "sub_langs" in data:
            cfg.sub_langs = [str(x) for x in data["sub_langs"]]
    if cfg.mode not in MODES:
        raise SystemExit(f"config: mode must be one of {', '.join(MODES)}")
    cfg.relay = env.get("MULTIPLEXI_RELAY_URL", cfg.relay)
    if env.get("MULTIPLEXI_HOST_API_KEY_FILE"):
        cfg.api_key = read_key_file(env["MULTIPLEXI_HOST_API_KEY_FILE"])
    cfg.api_key = env.get("MULTIPLEXI_HOST_API_KEY", cfg.api_key)
    if getattr(args, "relay", None):
        cfg.relay = args.relay
    if getattr(args, "api_key_file", None):
        cfg.api_key = read_key_file(args.api_key_file)
    cfg.relay = cfg.relay.rstrip("/")
    apply_defaults(args, cfg)
    return cfg


def apply_defaults(args: argparse.Namespace, cfg: Config) -> None:
    """Fill party/media options the command line left unset from the config."""
    if hasattr(args, "hours") and args.hours is None:
        args.hours = cfg.hours
    if hasattr(args, "autoadvance") and args.autoadvance is None:
        args.autoadvance = cfg.autoadvance
    if hasattr(args, "audio_lang") and args.audio_lang is None:
        args.audio_lang = cfg.audio_lang
    if hasattr(args, "sub_lang") and args.sub_lang is None:
        args.sub_lang = cfg.sub_langs
    if hasattr(args, "mode") and args.mode is None:
        args.mode = cfg.mode


# --- relay client -----------------------------------------------------------


class RelayError(Exception):
    def __init__(self, status: int, body: str):
        super().__init__(f"relay returned {status}: {body.strip()[:200]}")
        self.status = status


class Relay:
    def __init__(self, base: str, api_key: str):
        if not base:
            raise SystemExit("no relay URL: set relay_url in the config, MULTIPLEXI_RELAY_URL or --relay")
        if not api_key:
            raise SystemExit("no API key: set api_key_file in the config, MULTIPLEXI_HOST_API_KEY_FILE or --api-key-file")
        self.base = base
        self.api_key = api_key

    def request(self, method: str, path: str, body: bytes | None = None, content_type: str | None = None) -> tuple[int, bytes]:
        req = urllib.request.Request(self.base + path, data=body, method=method)
        # Cloudflare's Browser Integrity Check answers 403 (error 1010) to urllib's default User-Agent.
        req.add_header("User-Agent", USER_AGENT)
        req.add_header("Authorization", f"Bearer {self.api_key}")
        if content_type:
            req.add_header("Content-Type", content_type)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def call(self, method: str, path: str, data: Any = None) -> Any:
        body = None if data is None else json.dumps(data).encode()
        status, out = self.request(method, path, body, "application/json" if body else None)
        if status >= 300:
            raise RelayError(status, out.decode(errors="replace"))
        return json.loads(out) if out and out.strip().startswith(b"{") else None

    def put_party(self, pid: str, ends_at: int, autoadvance: bool) -> Any:
        return self.call("PUT", f"/v1/p/{pid}", {"ends_at": ends_at, "autoadvance": autoadvance})

    def status(self, pid: str) -> dict | None:
        try:
            return self.call("GET", f"/v1/p/{pid}")
        except RelayError as e:
            if e.status == 404:
                return None
            raise

    def put_queue(self, pid: str, items: list[dict]) -> None:
        self.call("PUT", f"/v1/p/{pid}/queue", items)

    def end(self, pid: str) -> None:
        self.call("POST", f"/v1/p/{pid}/end")


# --- local state ------------------------------------------------------------


def state_path(pid: str) -> Path:
    if not re.fullmatch(r"p_[a-z2-7]{26}", pid):
        raise SystemExit(f"not a party id: {pid}")
    return STATE_DIR / f"{pid}.json"


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = state_path(state["pid"])
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp, path)


def load_state(pid: str) -> dict:
    path = state_path(pid)
    if not path.exists():
        raise SystemExit(f"no local state for {pid} (looked in {path})")
    return json.loads(path.read_text())


def join_link(state: dict) -> str:
    return f"{state['relay']}/p/{state['pid']}#k={state['k']}"


# --- probing, track choice, labels -------------------------------------------


def ffprobe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)


def streams_of(probe: dict, kind: str) -> list[dict]:
    return [s for s in probe.get("streams", []) if s.get("codec_type") == kind]


def lang_of(stream: dict) -> str:
    return (stream.get("tags", {}).get("language") or "").lower()


def pick_stream(streams: list[dict], lang: str | None) -> int | None:
    """Index within `streams` of the first stream in `lang`, else the default, else the first."""
    if not streams:
        return None
    if lang:
        for i, s in enumerate(streams):
            if lang_of(s) == lang.lower():
                return i
    for i, s in enumerate(streams):
        if s.get("disposition", {}).get("default"):
            return i
    return 0


def pick_subtitle(streams: list[dict], lang: str) -> int | None:
    """First text subtitle stream in `lang`; no default fallback, the language was asked for."""
    for i, s in enumerate(streams):
        if lang_of(s) == lang.lower() and s.get("codec_name") in TEXT_SUB_CODECS:
            return i
    return None


def video_bitrate(probe: dict) -> float:
    v = streams_of(probe, "video")
    for src in (v[0] if v else {}, probe.get("format", {})):
        try:
            return float(src["bit_rate"])
        except (KeyError, TypeError, ValueError):
            pass
    return 0.0


PEAK_WINDOW_S = 10
SAMPLE_ABOVE_BYTES = 6_000_000_000


def peak_mbps(packets: str, window_s: int = PEAK_WINDOW_S) -> float:
    """Highest video bitrate over aligned windows, from ffprobe `packet=pts_time,size` CSV."""
    windows: dict[int, int] = {}
    for line in packets.splitlines():
        parts = line.strip().rstrip(",").split(",")
        if len(parts) != 2:
            continue
        try:
            t, size = float(parts[0]), int(parts[1])
        except ValueError:
            continue
        windows[int(t // window_s)] = windows.get(int(t // window_s), 0) + size
    return max(windows.values(), default=0) * 8 / window_s / 1e6


def scan_peak(path: Path, duration: float) -> float:
    """Peak video bitrate in Mb/s. Averages hide bursts: an episode averaging 6.7 Mb/s
    can spike to 44 Mb/s, which no upload keeps up with and which makes 50 MB segments.
    Files over 6 GB are sampled (40 stretches of 15 s) rather than read in full."""
    args = ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size", "-of", "csv=p=0"]
    if path.stat().st_size > SAMPLE_ABOVE_BYTES and duration > 600:
        args += ["-read_intervals", ",".join(f"{duration * i / 40:.0f}%+15" for i in range(40))]
    return peak_mbps(subprocess.run(args + [str(path)], capture_output=True, text=True).stdout)


def decide_mode(probe: dict, audio_index: int | None, budget_mbps: float, forced: str = "auto", burn: bool = False) -> str:
    if forced != "auto":
        return forced
    if burn:
        return "transcode"
    v = streams_of(probe, "video")
    if not v:
        raise ValueError("no video stream")
    a = streams_of(probe, "audio")
    video = v[0]
    browser_h264 = video.get("codec_name") == "h264" and video.get("pix_fmt") in ("yuv420p", "yuvj420p")
    if not browser_h264 or video_bitrate(probe) > 0.8 * budget_mbps * 1e6:
        return "transcode"
    if audio_index is not None and a[audio_index].get("codec_name") == "aac":
        return "copy"
    return "audio"


def describe(path: Path, group: str | None) -> dict:
    title = path.stem
    m = EPISODE_RE.search(title)
    label = f"S{int(m.group(1)):02d}E{int(m.group(2)):02d}" if m else title
    return {"title": title, "group": group or path.resolve().parent.name, "label": label}


# --- ffmpeg -----------------------------------------------------------------


def ffmpeg_supports_readrate() -> bool:
    out = subprocess.run(["ffmpeg", "-hide_banner", "-h", "long"], capture_output=True, text=True).stdout
    return re.search(r"^\s*-readrate\b", out, re.M) is not None


def check_tools() -> bool:
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            raise SystemExit(f"{tool} not found on PATH")
    version = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True).stdout.split("\n")[0]
    readrate = ffmpeg_supports_readrate()
    if not readrate:
        print(f"warning: {version} has no -readrate; prefire jobs will run unthrottled", file=sys.stderr)
    return readrate


MODE_ARGS = {
    "copy": ["-c", "copy"],
    "audio": ["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ac", "2"],
    "transcode": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-maxrate", "10M", "-bufsize", "20M",
                  "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ac", "2"],
}


def ffmpeg_args(item: dict, upload_base: str, keyinfo: Path, readrate: float | None) -> list[str]:
    args = ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error"]
    if readrate:
        args += ["-readrate", str(readrate)]
    args += ["-i", item["path"]]
    burn = item.get("burn_sub")
    if burn is not None:
        if item.get("burn_sub_text"):
            esc = item["path"].replace("\\", "\\\\").replace("'", "\\'").replace(":", "\\:")
            args += ["-filter_complex", f"[0:v:0]subtitles='{esc}':si={burn}[v]", "-map", "[v]"]
        else:
            args += ["-filter_complex", f"[0:v:0][0:s:{burn}]overlay[v]", "-map", "[v]"]
    else:
        args += ["-map", "0:v:0"]
    if item.get("audio_index") is not None:
        args += ["-map", f"0:a:{item['audio_index']}"]
    args += MODE_ARGS[item["mode"]]
    args += [
        "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "event", "-hls_flags", "periodic_rekey",
        "-hls_segment_type", "mpegts",
        "-hls_segment_filename", f"{upload_base}/seg_%06d.ts",
        "-hls_key_info_file", str(keyinfo),
        "-method", "PUT",
        f"{upload_base}/index.m3u8",
    ]
    return args


# --- upload proxy -----------------------------------------------------------


@dataclass
class JobProgress:
    pid: str
    iid: str
    segments: int = 0
    buffered_to: float = 0.0
    blocked: bool = False
    error: str | None = None


class UploadProxy:
    """Receives ffmpeg's PUTs on 127.0.0.1 and forwards them to the relay with the API key.

    ffmpeg's HLS muxer never reads PUT responses: it fires the next upload at
    once and exits 0 even if every upload failed. So this server is
    deliberately single-threaded. Requests are forwarded one at a time in
    arrival order, which keeps each segment ahead of the playlist that lists
    it and throttles ffmpeg through TCP backpressure; errors and 507s are
    recorded on the job; and flush() waits for everything ffmpeg sent.
    """

    def __init__(self, relay: Relay):
        self.relay = relay
        self.jobs: dict[str, JobProgress] = {}
        proxy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"  # one request per connection

            def log_message(self, *a: Any) -> None:
                pass

            def reply(self, status: int) -> None:
                self.send_response(status)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def read_body(self) -> bytes:
                if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                    parts = []
                    while True:
                        size = int(self.rfile.readline().split(b";")[0].strip(), 16)
                        if size == 0:
                            while self.rfile.readline().strip():
                                pass
                            return b"".join(parts)
                        parts.append(self.rfile.read(size))
                        self.rfile.readline()
                return self.rfile.read(int(self.headers.get("Content-Length", 0)))

            def do_PUT(self) -> None:
                body = self.read_body()
                parts = self.path.strip("/").split("/")
                job = proxy.jobs.get(parts[0]) if len(parts) == 2 else None
                if not job or not FILE_RE.match(parts[1]):
                    return self.reply(404)
                if job.blocked or job.error:
                    return self.reply(409)  # job is being stopped; drop what ffmpeg still sends
                status, out = proxy.relay.request("PUT", f"/v1/p/{job.pid}/i/{job.iid}/{parts[1]}", body)
                if status == 507:
                    job.blocked = True
                elif status >= 300:
                    job.error = f"{parts[1]}: {status} {out.decode(errors='replace').strip()[:120]}"
                elif parts[1].endswith(".ts"):
                    job.segments += 1
                elif parts[1] == "index.m3u8":
                    job.buffered_to = sum(float(x) for x in re.findall(rb"#EXTINF:([0-9.]+)", body))
                self.reply(status)

            def do_GET(self) -> None:  # flush marker: answered only after every earlier upload
                self.reply(204)

            def handle(self) -> None:
                try:
                    super().handle()
                except (BrokenPipeError, ConnectionResetError):
                    pass  # ffmpeg hung up without reading the reply, as usual

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def register(self, pid: str, iid: str) -> tuple[str, JobProgress]:
        token = secrets.token_urlsafe(16)
        job = self.jobs[token] = JobProgress(pid, iid)
        return f"http://127.0.0.1:{self.server.server_port}/{token}", job

    def flush(self) -> None:
        """Returns once every upload that reached the proxy before this call has been forwarded."""
        urllib.request.urlopen(f"http://127.0.0.1:{self.server.server_port}/flush", timeout=600).close()

    def unregister(self, base: str) -> None:
        self.jobs.pop(base.rsplit("/", 1)[1], None)

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


# --- queue scheduling -------------------------------------------------------


def upload_window(iids: list[str], current: str | None, ahead: int) -> list[str]:
    """The current item plus the next `ahead`; only these may be uploaded."""
    start = iids.index(current) if current in iids else 0
    return iids[start:start + 1 + ahead]


def next_job(items: list[dict], current: str | None, ahead: int) -> dict | None:
    """Highest-priority item in the window that still needs uploading."""
    window = upload_window([i["iid"] for i in items], current, ahead)
    by_iid = {i["iid"]: i for i in items}
    for iid in window:
        if by_iid[iid]["state"] in ("queued", "running"):
            return by_iid[iid]
    return None


# --- commands ---------------------------------------------------------------


def build_items(files: list[str], args: argparse.Namespace, cfg: Config) -> list[dict]:
    items = []
    for f in files:
        path = Path(f).expanduser().resolve()
        if not path.is_file():
            raise SystemExit(f"not a file: {f}")
        probe = ffprobe(path)
        audio = streams_of(probe, "audio")
        subs = streams_of(probe, "subtitle")
        audio_index = pick_stream(audio, args.audio_lang)
        burn = args.burn_sub
        if burn is not None and burn >= len(subs):
            raise SystemExit(f"{path.name}: no subtitle stream {burn} (has {len(subs)})")
        duration = float(probe.get("format", {}).get("duration") or 0)
        if duration <= 0:
            raise SystemExit(f"{path.name}: unknown duration")
        sub_tracks = {}
        for lang in args.sub_lang or []:
            idx = pick_subtitle(subs, lang)
            if idx is None:
                print(f"warning: {path.name}: no text subtitles in '{lang}'", file=sys.stderr)
            else:
                sub_tracks[lang.lower()] = idx
        mode = decide_mode(probe, audio_index, cfg.upload_budget_mbps, args.mode, burn is not None)
        if args.mode == "auto" and mode in ("copy", "audio"):
            peak = scan_peak(path, duration)
            if peak > 0.8 * cfg.upload_budget_mbps:
                print(f"{path.name}: video peaks at {peak:.0f} Mb/s, over 80% of the {cfg.upload_budget_mbps:g} Mb/s budget; transcoding")
                mode = "transcode"
        if burn is not None and mode != "transcode":
            raise SystemExit("--burn-sub needs transcode mode")
        items.append({
            "iid": random_id("i_", 16),
            "path": str(path),
            "duration_s": round(duration, 3),
            "audio_index": audio_index,
            "mode": mode,
            "mode_auto": args.mode == "auto",
            "subs": sub_tracks,
            "burn_sub": burn,
            "burn_sub_text": burn is not None and subs[burn].get("codec_name") in TEXT_SUB_CODECS,
            "meta": {**describe(path, args.group), **({"subs": sorted(sub_tracks)} if sub_tracks else {})},
            "state": "queued",
            "attempts": 0,
        })
    return items


def push_queue(relay: Relay, state: dict) -> None:
    mk = meta_key(b64u_decode(state["k"]), state["pid"])
    relay.put_queue(state["pid"], [
        {"iid": i["iid"], "meta": seal(mk, json.dumps(i["meta"], ensure_ascii=False).encode()), "duration_s": i["duration_s"]}
        for i in state["items"]
    ])


def cmd_create(args: argparse.Namespace, cfg: Config) -> dict:
    relay = Relay(cfg.relay, cfg.api_key)
    pid = random_id("p_", 26)
    state = {
        "pid": pid,
        "k": b64u(secrets.token_bytes(32)),
        "relay": cfg.relay,
        "ends_at": int((time.time() + args.hours * 3600) * 1000),
        "autoadvance": args.autoadvance,
        "items": [],
    }
    relay.put_party(pid, state["ends_at"], state["autoadvance"])
    save_state(state)
    if args.command == "create":
        print(join_link(state))
    return state


def cmd_add(args: argparse.Namespace, cfg: Config, state: dict | None = None) -> dict:
    relay = Relay(cfg.relay, cfg.api_key)
    state = state or load_state(args.pid)
    new = build_items(args.files, args, cfg)
    if len(state["items"]) + len(new) > QUEUE_LIMIT:
        raise SystemExit(f"the queue holds at most {QUEUE_LIMIT} items")
    state["items"] += new
    push_queue(relay, state)
    save_state(state)
    for i in new:
        print(f"queued {i['iid']}  {i['meta']['label']}  ({i['mode']}, {fmt_duration(i['duration_s'])})")
    return state


def fmt_duration(s: float) -> str:
    s = round(s)
    return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


def fmt_progress(n: int, total: int, item: dict, job: JobProgress, note: str = "") -> str:
    return (f"[{n}/{total}] {item['meta']['label'][:40]:<40} {item['mode']:<9} "
            f"{job.segments:>5} segments  {fmt_duration(job.buffered_to):>7} / {fmt_duration(item['duration_s'])}{note}")


class Worker:
    def __init__(self, cfg: Config, state: dict):
        self.cfg = cfg
        self.state = state
        self.relay = Relay(state["relay"], cfg.api_key)
        self.readrate = check_tools()
        self.tty = sys.stdout.isatty()
        self.blocked_at: dict[str, int] = {}

    def line(self, text: str, final: bool = False) -> None:
        if self.tty:
            print(f"\r\033[K{text}", end="\n" if final else "", flush=True)
        elif final:
            print(text, flush=True)

    def eligible(self, status: dict) -> list[dict]:
        """Items that may run now: blocked ones only once the relay has freed space, and
        done ones again if the relay evicted them (someone went back with prev)."""
        remote = {r["iid"]: r for r in status["items"]}
        window = set(upload_window([i["iid"] for i in self.state["items"]], status.get("current_iid"), self.cfg.prefire_ahead))
        for i in self.state["items"]:
            if i["state"] == "blocked" and status["bytes_used"] < self.blocked_at.get(i["iid"], 0):
                i["state"] = "queued"
            r = remote.get(i["iid"])
            if i["state"] == "done" and i["iid"] in window and r is not None and r["bytes"] == 0:
                i["state"] = "queued"
                i["attempts"] = 0
                i.pop("subs_uploaded", None)  # eviction deleted those too
        return self.state["items"]

    def run(self) -> None:
        items = self.state["items"]
        for i in items:
            if i["state"] in ("running", "blocked"):  # interrupted: restart from the beginning
                i["state"] = "queued"
        save_state(self.state)
        proxy = UploadProxy(self.relay)
        try:
            while True:
                status = self.relay.status(self.state["pid"])
                if status is None:
                    print("party has ended on the relay")
                    return
                item = next_job(self.eligible(status), status.get("current_iid"), self.cfg.prefire_ahead)
                if item is None:
                    if all(i["state"] in ("done", "failed") for i in items):
                        failed = sum(i["state"] == "failed" for i in items)
                        print("all items uploaded" if not failed else f"nothing left to upload; {failed} item(s) FAILED")
                        return
                    time.sleep(POLL_S)
                    continue
                self.run_job(proxy, item, item["iid"] == status.get("current_iid") or status.get("current_iid") is None)
        finally:
            proxy.close()

    def run_job(self, proxy: UploadProxy, item: dict, is_current: bool) -> None:
        items = self.state["items"]
        n = items.index(item) + 1
        item["state"] = "running"
        save_state(self.state)
        base, job = proxy.register(self.state["pid"], item["iid"])
        tmp = Path(tempfile.mkdtemp(prefix="multiplexi-"))  # mode 700
        proc = None
        outcome = "queued"  # anything unexpected (including Ctrl-C) restarts the item next run
        try:
            key_path = tmp / "item.key"
            keyinfo = tmp / "keyinfo"
            for path, data in ((key_path, item_key(b64u_decode(self.state["k"]), self.state["pid"], item["iid"])),
                               (keyinfo, f"partykey:{item['iid']}\n{key_path}\n".encode())):
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
            if item["subs"] and not item.get("subs_uploaded"):
                # Before the video, so viewers find them when the item loads.
                self.upload_subs(item)
                item["subs_uploaded"] = True
            readrate = None if is_current or not self.readrate else self.cfg.prefire_readrate
            proc = subprocess.Popen(ffmpeg_args(item, base, keyinfo, readrate), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            stderr: list[bytes] = []
            threading.Thread(target=lambda: stderr.extend(proc.stderr), daemon=True).start()
            next_poll = time.monotonic() + POLL_S
            preempted = False
            while proc.poll() is None:
                self.line(fmt_progress(n, len(items), item, job, "" if is_current else "  (prefire)"))
                if job.blocked or job.error:
                    proc.terminate()
                    break
                if time.monotonic() >= next_poll:
                    next_poll = time.monotonic() + POLL_S
                    status = self.relay.status(self.state["pid"])
                    best = status and next_job(items, status.get("current_iid"), self.cfg.prefire_ahead)
                    if status is None or (best is not None and best is not item):
                        preempted = True
                        proxy.unregister(base)  # drop its remaining uploads
                        proc.terminate()
                        break
                time.sleep(0.5)
            code = proc.wait()
            proxy.flush()
            if job.blocked:
                status = self.relay.status(self.state["pid"]) or {"bytes_used": 0}
                self.blocked_at[item["iid"]] = status["bytes_used"]
                outcome = "blocked"
                self.line(fmt_progress(n, len(items), item, job, "  blocked: relay storage full"), final=True)
            elif preempted:
                outcome = "queued"
                self.line(fmt_progress(n, len(items), item, job, "  paused for a higher-priority item"), final=True)
            elif code == 0 and not job.error:
                outcome = "done"
                self.line(fmt_progress(n, len(items), item, job, "  done"), final=True)
            elif job.error and " 413 " in job.error and item["mode"] != "transcode" and item.get("mode_auto", True):
                # A segment over the relay's 32 MiB limit: the source bursts too hard to copy.
                item["mode"] = "transcode"
                outcome = "queued"
                self.line(fmt_progress(n, len(items), item, job, "  segment too large; retrying as transcode"), final=True)
            else:
                item["attempts"] += 1
                outcome = "queued" if item["attempts"] < MAX_ATTEMPTS else "failed"
                tail = b"".join(stderr).decode(errors="replace").strip().splitlines()
                why = job.error or (tail[-1] if tail else f"exit {code}")
                note = f"  {'retrying' if outcome == 'queued' else 'FAILED'}: {why}"
                self.line(fmt_progress(n, len(items), item, job, note), final=True)
        finally:
            if proc and proc.poll() is None:
                proc.kill()
                proc.wait()
            shutil.rmtree(tmp, ignore_errors=True)
            proxy.unregister(base)
            item["state"] = outcome
            save_state(self.state)

    def upload_subs(self, item: dict) -> None:
        mk = meta_key(b64u_decode(self.state["k"]), self.state["pid"])
        for lang, idx in item["subs"].items():
            vtt = subprocess.run(
                ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-i", item["path"],
                 "-map", f"0:s:{idx}", "-f", "webvtt", "-"],
                capture_output=True, check=True,
            ).stdout
            status, out = self.relay.request("PUT", f"/v1/p/{self.state['pid']}/i/{item['iid']}/sub_{lang}.vtt.enc",
                                             seal(mk, vtt).encode())
            if status >= 300:
                raise RelayError(status, out.decode(errors="replace"))


def cmd_run(args: argparse.Namespace, cfg: Config, state: dict | None = None) -> None:
    state = state or load_state(args.pid)
    Worker(cfg, state).run()


def cmd_status(args: argparse.Namespace, cfg: Config) -> None:
    state = load_state(args.pid)
    status = Relay(state["relay"], cfg.api_key).status(state["pid"])
    if status is None:
        print("party not found on the relay (ended or expired)")
        return
    remote = {i["iid"]: i for i in status["items"]}
    print(f"{state['pid']}  {status['bytes_used'] / 1e9:.2f} / {status['max_bytes'] / 1e9:.1f} GB  "
          f"ends {time.strftime('%Y-%m-%d %H:%M', time.localtime(status['ends_at'] / 1000))}")
    for n, i in enumerate(state["items"], 1):
        r = remote.get(i["iid"], {})
        mark = ">" if i["iid"] == status["current_iid"] else " "
        print(f"{mark} {n:>2}. {i['meta']['label'][:40]:<40} {i['state']:<8} "
              f"{fmt_duration(r.get('buffered_to', 0)):>7} / {fmt_duration(i['duration_s'])}{'  complete' if r.get('complete') else ''}")


def cmd_end(args: argparse.Namespace, cfg: Config) -> None:
    state = load_state(args.pid)
    Relay(state["relay"], cfg.api_key).end(state["pid"])
    state_path(state["pid"]).unlink()
    print(f"ended {state['pid']}")


def cmd_list(args: argparse.Namespace, cfg: Config) -> None:
    for path in sorted(STATE_DIR.glob("p_*.json")) if STATE_DIR.exists() else []:
        s = json.loads(path.read_text())
        done = sum(i["state"] == "done" for i in s["items"])
        ends = time.strftime("%Y-%m-%d %H:%M", time.localtime(s["ends_at"] / 1000))
        print(f"{s['pid']}  {done}/{len(s['items'])} uploaded  ends {ends}  {s['relay']}")


def cmd_party(args: argparse.Namespace, cfg: Config) -> None:
    state = cmd_create(args, cfg)
    cmd_add(args, cfg, state)
    print(f"\n{join_link(state)}\n", flush=True)
    try:
        cmd_run(args, cfg, state)
    finally:
        print(f"\nparty {state['pid']} stays open; join link:\n{join_link(state)}")


# --- CLI --------------------------------------------------------------------


def parser() -> argparse.ArgumentParser:
    # No abbreviations: "--api-key SECRET" must fail, not quietly become --api-key-file.
    p = argparse.ArgumentParser(prog=APP, description=__doc__.split("\n\n")[0], allow_abbrev=False)
    p.add_argument("--config", metavar="PATH", help="read only this config file")
    p.add_argument("--relay", help="relay base URL, e.g. https://party.aenri.cc")
    p.add_argument("--api-key-file", help="file holding HOST_API_KEY (never pass the key itself)")
    sub = p.add_subparsers(dest="command", required=True)

    def media_opts(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("files", nargs="+", metavar="FILE")
        sp.add_argument("--audio-lang", help="preferred audio language, e.g. jpn")
        sp.add_argument("--sub-lang", action="append", help="subtitle language to upload (repeatable)")
        sp.add_argument("--mode", choices=MODES, help="default auto")
        sp.add_argument("--burn-sub", type=int, metavar="INDEX", help="burn in subtitle stream INDEX (forces transcode)")
        sp.add_argument("--group", help="queue group name (default: parent folder)")

    def party_opts(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--hours", type=float, help="party length (default 4, at most 48)")
        sp.add_argument("--autoadvance", action=argparse.BooleanOptionalAction, help="play the next item when one ends (default on)")

    sp = sub.add_parser("party", help="create + add + run in one go")
    media_opts(sp)
    party_opts(sp)
    party_opts(sub.add_parser("create", help="create a party and print its join link"))
    sp = sub.add_parser("add", help="append files to a party's queue")
    sp.add_argument("pid")
    media_opts(sp)
    for name, help in (("run", "upload worker; Ctrl-C stops it, the party stays open"),
                       ("status", "show relay usage and job states"), ("end", "end the party and delete its key")):
        sub.add_parser(name, help=help).add_argument("pid")
    sub.add_parser("list", help="parties with local state")
    return p


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    cfg = load_config(args)
    if getattr(args, "hours", None) is not None and not 0 < args.hours <= 48:
        raise SystemExit("hours must be between 0 and 48")

    def on_term(*_: Any) -> None:
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, signal.default_int_handler)  # even if started in the background

    commands = {"party": cmd_party, "create": cmd_create, "add": cmd_add, "run": cmd_run,
                "status": cmd_status, "end": cmd_end, "list": cmd_list}
    try:
        commands[args.command](args, cfg)
    except KeyboardInterrupt:
        print("\nstopped", file=sys.stderr)
        return 130
    except RelayError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
