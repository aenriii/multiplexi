"""Tests for multiplexi.py: python3 -m pytest tools/"""

import argparse
import importlib.util
import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("multiplexi", HERE / "multiplexi.py")
wp = importlib.util.module_from_spec(spec)
sys.modules["multiplexi"] = wp
spec.loader.exec_module(wp)

VECTORS = json.loads((HERE / "vectors.json").read_text())


# --- shared crypto vectors ----------------------------------------------------


def test_rfc5869():
    r = VECTORS["rfc5869"]
    okm = wp.hkdf(bytes.fromhex(r["ikm_hex"]), bytes.fromhex(r["salt_hex"]), bytes.fromhex(r["info_hex"]), r["length"])
    assert okm.hex() == r["okm_hex"]


@pytest.mark.parametrize("v", VECTORS["hkdf"], ids=lambda v: v["pid"])
def test_hkdf_vectors(v):
    k = wp.b64u_decode(v["k"])
    assert wp.meta_key(k, v["pid"]).hex() == v["meta_key_hex"]
    for item in v["items"]:
        assert wp.item_key(k, v["pid"], item["iid"]).hex() == item["key_hex"]


@pytest.mark.parametrize("v", VECTORS["blobs"])
def test_blob_vectors(v):
    mk = wp.meta_key(wp.b64u_decode(v["k"]), v["pid"])
    assert wp.open_blob(mk, v["blob"]).decode() == v["plaintext"]
    assert wp.seal(mk, v["plaintext"].encode(), bytes.fromhex(v["nonce_hex"])) == v["blob"]


def test_ids():
    assert wp.re.fullmatch(r"p_[a-z2-7]{26}", wp.random_id("p_", 26))
    assert wp.re.fullmatch(r"i_[a-z2-7]{16}", wp.random_id("i_", 16))


# --- argument parsing and config ---------------------------------------------


def test_party_args():
    a = wp.parser().parse_args(["party", "a.mkv", "b.mkv", "--audio-lang", "jpn", "--sub-lang", "eng",
                                "--sub-lang", "spa", "--mode", "copy", "--burn-sub", "2", "--group", "G", "--hours", "3"])
    assert (a.command, a.files, a.audio_lang, a.sub_lang, a.mode, a.burn_sub, a.group, a.hours) == \
        ("party", ["a.mkv", "b.mkv"], "jpn", ["eng", "spa"], "copy", 2, "G", 3.0)
    assert a.autoadvance is None  # unset: the config decides


def test_add_and_simple_commands():
    a = wp.parser().parse_args(["add", "p_x", "c.mkv"])
    assert (a.pid, a.files, a.mode) == ("p_x", ["c.mkv"], None)  # unset: the config decides
    for cmd in ("run", "status", "end"):
        assert wp.parser().parse_args([cmd, "p_x"]).pid == "p_x"
    assert wp.parser().parse_args(["create", "--no-autoadvance"]).autoadvance is False


def test_no_plain_api_key_flag():
    with pytest.raises(SystemExit):
        wp.parser().parse_args(["--api-key", "secret", "list"])


def test_config_precedence(tmp_path):
    keyfile = tmp_path / "key"
    keyfile.write_text("from-file\n")
    flagkey = tmp_path / "flagkey"
    flagkey.write_text("from-flag")
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(f'relay_url = "https://toml.example"\napi_key_file = "{keyfile}"\nprefire_ahead = 4\n')
    none = argparse.Namespace(relay=None, api_key_file=None)

    c = wp.load_config(none, env={}, paths=[cfg_path])
    assert (c.relay, c.api_key, c.prefire_ahead, c.prefire_readrate) == ("https://toml.example", "from-file", 4, 3)

    c = wp.load_config(none, env={"MULTIPLEXI_RELAY_URL": "https://env.example/", "MULTIPLEXI_HOST_API_KEY": "from-env"}, paths=[cfg_path])
    assert (c.relay, c.api_key) == ("https://env.example", "from-env")

    flags = argparse.Namespace(relay="https://flag.example", api_key_file=str(flagkey))
    c = wp.load_config(flags, env={"MULTIPLEXI_RELAY_URL": "https://env.example", "MULTIPLEXI_HOST_API_KEY": "from-env"}, paths=[cfg_path])
    assert (c.relay, c.api_key) == ("https://flag.example", "from-flag")

    c = wp.load_config(none, env={"MULTIPLEXI_HOST_API_KEY_FILE": str(flagkey)}, paths=[cfg_path])
    assert c.api_key == "from-flag"


def test_config_paths_follow_xdg(tmp_path):
    env = {"XDG_CONFIG_DIRS": "/a:/b", "XDG_CONFIG_HOME": str(tmp_path)}
    assert wp.config_paths(env) == [Path("/b/multiplexi/config.toml"), Path("/a/multiplexi/config.toml"),
                                    tmp_path / "multiplexi" / "config.toml"]
    assert wp.config_paths({"MULTIPLEXI_CONFIG": "/x.toml", **env}) == [Path("/x.toml")]
    assert wp.config_paths({})[0] == Path("/etc/xdg/multiplexi/config.toml")


def test_user_config_overrides_system_and_fills_defaults(tmp_path):
    system = tmp_path / "etc" / "multiplexi" / "config.toml"
    user = tmp_path / "home" / "multiplexi" / "config.toml"
    for f in (system, user):
        f.parent.mkdir(parents=True)
    system.write_text('relay_url = "https://system.example"\naudio_lang = "jpn"\nhours = 6\nautoadvance = false\n')
    user.write_text('sub_langs = ["eng"]\nhours = 2\n')
    env = {"XDG_CONFIG_DIRS": str(tmp_path / "etc"), "XDG_CONFIG_HOME": str(tmp_path / "home")}

    args = wp.parser().parse_args(["party", "a.mkv"])
    c = wp.load_config(args, env=env)
    assert c.relay == "https://system.example"
    assert (args.audio_lang, args.sub_lang, args.hours, args.autoadvance, args.mode) == ("jpn", ["eng"], 2, False, "auto")

    args = wp.parser().parse_args(["party", "a.mkv", "--audio-lang", "eng", "--hours", "1", "--autoadvance"])
    wp.load_config(args, env=env)
    assert (args.audio_lang, args.hours, args.autoadvance) == ("eng", 1, True)


def test_bad_mode_in_config(tmp_path):
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text('mode = "fast"\n')
    with pytest.raises(SystemExit):
        wp.load_config(argparse.Namespace(), env={}, paths=[cfg_path])


# --- labels -----------------------------------------------------------------


@pytest.mark.parametrize("name,label", [
    ("Show.S02E03.1080p.mkv", "S02E03"),
    ("show s1e4 title.mkv", "S01E04"),
    ("Show - S01 E120.mkv", "S01E120"),
    ("Show_S10E05_x264.mp4", "S10E05"),
    ("Movie (2019).mkv", "Movie (2019)"),
    ("PS1E02.mkv", "PS1E02"),  # no word boundary: not an episode tag
])
def test_labels(name, label, tmp_path):
    d = wp.describe(tmp_path / "Some Show" / name, None)
    assert d["label"] == label
    assert d["title"] == Path(name).stem
    assert d["group"] == "Some Show"
    assert wp.describe(tmp_path / name, "Override")["group"] == "Override"


# --- track selection and modes ------------------------------------------------


def probe(*streams, bit_rate="5000000"):
    return {"streams": list(streams), "format": {"duration": "1440.0", "bit_rate": bit_rate}}


H264 = {"codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p"}


def audio(codec, lang=None, default=0):
    s = {"codec_type": "audio", "codec_name": codec, "disposition": {"default": default}}
    if lang:
        s["tags"] = {"language": lang}
    return s


def test_audio_by_language_not_index():
    a = probe(H264, audio("aac", "eng", 1), audio("aac", "jpn"))
    b = probe(H264, audio("aac", "jpn"), audio("aac", "eng", 1))
    assert wp.pick_stream(wp.streams_of(a, "audio"), "jpn") == 1
    assert wp.pick_stream(wp.streams_of(b, "audio"), "jpn") == 0


def test_audio_fallbacks():
    p = probe(H264, audio("aac", "eng"), audio("aac", "fra", 1))
    streams = wp.streams_of(p, "audio")
    assert wp.pick_stream(streams, "jpn") == 1  # no match: default
    assert wp.pick_stream(streams, None) == 1
    assert wp.pick_stream(wp.streams_of(probe(H264, audio("aac"), audio("aac")), "audio"), "jpn") == 0
    assert wp.pick_stream([], "jpn") is None
    assert wp.pick_stream(streams, "ENG") == 0


def test_subtitles_text_only():
    subs = [
        {"codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle", "tags": {"language": "eng"}},
        {"codec_type": "subtitle", "codec_name": "subrip", "tags": {"language": "eng"}},
    ]
    assert wp.pick_subtitle(subs, "eng") == 1
    assert wp.pick_subtitle(subs[:1], "eng") is None
    assert wp.pick_subtitle(subs, "jpn") is None


def test_canned_ffprobe_mkv():
    canned = {
        "streams": [
            {"index": 0, "codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p", "disposition": {"default": 1}},
            {"index": 1, "codec_type": "audio", "codec_name": "flac", "disposition": {"default": 1}, "tags": {"language": "eng"}},
            {"index": 2, "codec_type": "audio", "codec_name": "aac", "disposition": {"default": 0}, "tags": {"language": "jpn"}},
            {"index": 3, "codec_type": "subtitle", "codec_name": "ass", "tags": {"language": "eng"}},
        ],
        "format": {"duration": "1420.5", "bit_rate": "6000000"},
    }
    a = wp.pick_stream(wp.streams_of(canned, "audio"), "jpn")
    assert a == 1
    assert wp.decide_mode(canned, a, 35) == "copy"
    eng = wp.pick_stream(wp.streams_of(canned, "audio"), "eng")
    assert wp.decide_mode(canned, eng, 35) == "audio"


def test_modes():
    assert wp.decide_mode(probe(H264, audio("aac")), 0, 35) == "copy"
    assert wp.decide_mode(probe(H264, audio("opus")), 0, 35) == "audio"
    assert wp.decide_mode(probe(H264), None, 35) == "audio"
    assert wp.decide_mode(probe({**H264, "codec_name": "hevc"}, audio("aac")), 0, 35) == "transcode"
    assert wp.decide_mode(probe({**H264, "pix_fmt": "yuv420p10le"}, audio("aac")), 0, 35) == "transcode"
    # over 80% of the upload budget
    assert wp.decide_mode(probe(H264, audio("aac"), bit_rate="29000000"), 0, 35) == "transcode"
    assert wp.decide_mode(probe({**H264, "bit_rate": "27000000"}, audio("aac"), bit_rate="40000000"), 0, 35) == "copy"
    assert wp.decide_mode(probe(H264, audio("aac")), 0, 35, burn=True) == "transcode"
    assert wp.decide_mode(probe(H264, audio("aac")), 0, 35, forced="audio") == "audio"


def test_ffmpeg_args_hide_secrets(tmp_path):
    item = {"path": "/m/a.mkv", "audio_index": 1, "mode": "copy", "burn_sub": None}
    args = wp.ffmpeg_args(item, "http://127.0.0.1:1/tok", tmp_path / "keyinfo", 3)
    joined = " ".join(args)
    assert "Authorization" not in joined and "Bearer" not in joined
    assert args[args.index("-readrate") + 1] == "3" and args.index("-readrate") < args.index("-i")
    assert "-map" in args and "0:a:1" in args
    assert "periodic_rekey" in args and "mpegts" in args
    assert "-readrate" not in wp.ffmpeg_args(item, "http://x", tmp_path / "k", None)


# --- prefire window -----------------------------------------------------------


IIDS = [f"i{n}" for n in range(10)]


def test_upload_window():
    assert wp.upload_window(IIDS, "i0", 2) == ["i0", "i1", "i2"]
    assert wp.upload_window(IIDS, "i4", 2) == ["i4", "i5", "i6"]
    assert wp.upload_window(IIDS, "i9", 2) == ["i9"]
    assert wp.upload_window(IIDS, None, 2) == ["i0", "i1", "i2"]
    assert wp.upload_window(IIDS, "i3", 0) == ["i3"]


def items(states):
    return [{"iid": f"i{n}", "state": s} for n, s in enumerate(states)]


def test_next_job_priority():
    q = items(["done", "queued", "queued", "queued"] + ["queued"] * 6)
    assert wp.next_job(q, "i0", 2)["iid"] == "i1"
    assert wp.next_job(q, "i2", 2)["iid"] == "i2"  # current first
    q = items(["done", "done", "done"] + ["queued"] * 7)
    assert wp.next_job(q, "i0", 2) is None  # i3 is outside the window
    q = items(["failed", "queued"] + ["queued"] * 8)
    assert wp.next_job(q, "i0", 2)["iid"] == "i1"
    q = items(["blocked", "queued"] + ["queued"] * 8)
    assert wp.next_job(q, "i0", 2)["iid"] == "i1"


def test_window_never_exceeds_current_plus_ahead():
    """Simulate a 10-item queue: at no point is anything past current + ahead picked."""
    q = items(["queued"] * 10)
    for current in range(10):
        while (job := wp.next_job(q, f"i{current}", 2)) is not None:
            assert current <= int(job["iid"][1:]) <= current + 2
            job["state"] = "done"
        assert all(i["state"] == "queued" for i in q[current + 3:])


def test_evicted_and_blocked_items_requeue():
    w = wp.Worker.__new__(wp.Worker)  # skip ffmpeg checks
    w.state = {"items": [{"iid": "i0", "state": "done", "attempts": 1}, {"iid": "i1", "state": "done", "attempts": 0},
                         {"iid": "i2", "state": "blocked", "attempts": 0}]}
    w.blocked_at = {"i2": 5000}
    w.cfg = wp.Config(prefire_ahead=2)
    status = {"bytes_used": 4000, "current_iid": "i0",
              "items": [{"iid": "i0", "bytes": 0}, {"iid": "i1", "bytes": 10}, {"iid": "i2", "bytes": 0}]}
    assert [i["state"] for i in w.eligible(status)] == ["queued", "done", "queued"]
    # an evicted item behind the window stays done
    w.state["items"][0]["state"] = "done"
    status["current_iid"] = "i1"
    w.cfg = wp.Config(prefire_ahead=0)
    assert w.eligible(status)[0]["state"] == "done"
    w.state["items"][2]["state"] = "blocked"
    status["bytes_used"] = 6000  # still no room
    assert w.eligible(status)[2]["state"] == "blocked"


def test_peak_mbps_finds_bursts_that_averages_hide():
    # 60 s at ~2 Mb/s, with one 10 s window at 44 Mb/s (like the Adventure Time episode).
    lines = [f"{t / 2:.3f},{125_000}" for t in range(120)]  # 0.5 s packets of 125 kB = 2 Mb/s
    lines += [f"{20 + t / 10:.3f},{550_000}" for t in range(100)]  # 10 s of 5.5 MB/s
    lines += ["N/A,100", "garbage", ""]
    assert round(wp.peak_mbps("\n".join(lines))) == 46
    assert wp.peak_mbps("") == 0


def test_scan_peak_samples_big_files(tmp_path, monkeypatch):
    seen = {}

    def fake_run(args, **kw):
        seen["args"] = args
        return wp.subprocess.CompletedProcess(args, 0, stdout="0.0,1000\n", stderr="")

    monkeypatch.setattr(wp.subprocess, "run", fake_run)
    small = tmp_path / "small.mkv"
    small.write_bytes(b"x")
    wp.scan_peak(small, 3600)
    assert "-read_intervals" not in seen["args"]
    monkeypatch.setattr(wp, "SAMPLE_ABOVE_BYTES", 0)
    wp.scan_peak(small, 3600)
    intervals = seen["args"][seen["args"].index("-read_intervals") + 1].split(",")
    assert len(intervals) == 40 and intervals[0] == "0%+15" and intervals[1] == "90%+15"
