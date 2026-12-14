import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import type { Bytes } from "./crypto";
import { deriveMetaKey } from "./crypto";
import { readJoin } from "./join";
import { decryptQueue, fmtTime, groupQueue, maxSeek, type Entry, type Meta } from "./meta";
import { mediaSupported, Player } from "./player";
import { DEFAULT_SUB_STYLE, SUB_COLORS, cueCss, loadSubStyle, saveSubStyle, type SubColor, type SubStyle } from "./subs";
import { Follower, SyncClient, type Buf, type State, type Viewer } from "./sync";

const NAME_KEY = "wp:name";
const SUB_KEY = "wp:sub";
const VOLUME_KEY = "wp:volume";
const MUTED_KEY = "wp:muted";

function useTick(ms: number) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const t = setInterval(bump, ms);
    return () => clearInterval(t);
  }, [ms]);
}

function Screen({ title, children }: { title: string; children?: preact.ComponentChildren }) {
  return (
    <main class="screen">
      <div class="card">
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function App() {
  const join = useMemo(() => readJoin(location, history, sessionStorage), []);
  if (!join.ok) {
    if (join.error === "no_party") return <Screen title="No party here"><p>Open the join link you were sent.</p></Screen>;
    return (
      <Screen title="This link is missing its key">
        <p>Ask the host for the full join link, including the part after <code>#</code>.</p>
      </Screen>
    );
  }
  if (!mediaSupported()) {
    return <Screen title="Unsupported browser"><p>This browser has no Media Source support, so it can't play the party.</p></Screen>;
  }
  return <Party pid={join.pid} k={join.k} />;
}

type Live = { sync: SyncClient; player: Player; follower: Follower };

function Party({ pid, k }: { pid: string; k: Bytes }) {
  const [name, setName] = useState(localStorage.getItem(NAME_KEY) ?? "");
  const [joined, setJoined] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [bufs, setBufs] = useState<Map<string, Buf>>(new Map());
  const [roster, setRoster] = useState<Viewer[]>([]);
  const [flash, setFlash] = useState<{ text: string; until: number } | null>(null);
  const [playerMsg, setPlayerMsg] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [online, setOnline] = useState(false);
  const [subLang, setSubLang] = useState<string | null>(localStorage.getItem(SUB_KEY));
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const live = useRef<Live | null>(null);
  const subLangRef = useRef(subLang);
  // Volume and subtitle look are this viewer's own; they are never synced.
  const [volume, setVolume] = useState(() => {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return localStorage.getItem(VOLUME_KEY) !== null && v >= 0 && v <= 1 ? v : 1;
  });
  const [muted, setMuted] = useState(localStorage.getItem(MUTED_KEY) === "1");
  const [subStyle, setSubStyle] = useState<SubStyle>(() => loadSubStyle(localStorage));
  const [subPanel, setSubPanel] = useState(false);
  useTick(250);

  useEffect(() => () => {
    live.current?.sync.close();
    live.current?.follower.stop();
    live.current?.player.destroy();
  }, []);

  function start(e: Event) {
    e.preventDefault();
    const n = name.trim().slice(0, 32) || "viewer";
    localStorage.setItem(NAME_KEY, n);
    setName(n);
    const video = videoRef.current!;
    // This click is the user gesture autoplay needs; after it, the viewer's own volume applies.
    video.muted = muted;
    video.volume = volume;

    const metaKey = deriveMetaKey(k, pid);
    const metaCache = new Map<string, Meta>();
    let queued: Promise<Entry[]> = Promise.resolve([]);
    const player = new Player(video, pid, k, setPlayerMsg);
    player.showSubtitles(subLangRef.current);
    player.setSubtitleLift(subStyle.lift);
    const ws = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/p/${pid}/ws`;
    const sync = new SyncClient(ws, n, {
      state: (s) => {
        setState(s);
        follower.apply(s);
      },
      queue: (items) => {
        const p = (queued = metaKey.then((mk) => decryptQueue(mk, items, metaCache)));
        p.then((es) => queued === p && setEntries(es));
      },
      buf: (b) => {
        setBufs(new Map(sync.bufs));
        player.bufferChanged(b.iid);
      },
      roster: setRoster,
      nack: (nk) => {
        if (nk.reason === "unbuffered") setFlash({ text: "waiting for upload", until: Date.now() + 3000 });
      },
      ended: () => {
        setEnded(true);
        follower.stop();
        player.destroy();
      },
      connection: setOnline,
    });
    const follower = new Follower(video, sync, (iid) => {
      player.load(iid);
      queued.then(async (es) => {
        const subs = es.find((x) => x.iid === iid)?.info.subs;
        if (subs?.length) await player.setSubtitles(iid, subs, await metaKey);
      });
    });
    live.current = { sync, player, follower };
    sync.connect();
    setJoined(true);
  }

  const sync = live.current?.sync;
  const current = entries.find((e) => e.iid === state?.iid);
  const idx = entries.findIndex((e) => e.iid === state?.iid);
  const buf = state?.iid ? bufs.get(state.iid) : undefined;
  const duration = current?.duration_s ?? 0;
  const allowed = maxSeek(buf, duration);
  const position = videoRef.current?.currentTime ?? 0;
  const countdown = state?.countdown_until && sync ? Math.ceil((state.countdown_until - sync.now()) / 1000) : 0;
  const stalled = roster.filter((v) => !v.ok).map((v) => v.name);
  const intent = !!state && (state.playing || state.waiting);

  useEffect(() => {
    document.title = current ? `${current.info.label} · watch party` : "watch party";
  }, [current?.info.label]);

  let notice: string | null = null;
  if (ended) notice = null;
  else if (joined && !online) notice = "reconnecting…";
  else if (state?.waiting) notice = stalled.length ? `waiting for ${stalled.join(", ")}` : "waiting for upload";
  else if (flash && flash.until > Date.now()) notice = flash.text;
  else if (playerMsg) notice = playerMsg;

  const cmd = (op: "play" | "pause" | "seek" | "next" | "prev", extra?: { pos?: number }) => sync?.cmd(op, extra);
  const togglePlay = () => cmd(intent ? "pause" : "play");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!joined || (e.target as HTMLElement).tagName === "INPUT") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    const video = videoRef.current;
    localStorage.setItem(VOLUME_KEY, String(volume));
    localStorage.setItem(MUTED_KEY, muted ? "1" : "0");
    if (video && joined) {
      video.volume = volume;
      video.muted = muted;
    }
  }, [volume, muted, joined]);

  const changeSubStyle = (patch: Partial<SubStyle>) => {
    const next = { ...subStyle, ...patch };
    setSubStyle(next);
    saveSubStyle(localStorage, next);
    live.current?.player.setSubtitleLift(next.lift);
  };

  const chooseSub = (lang: string | null) => {
    setSubLang(lang);
    subLangRef.current = lang;
    if (lang) localStorage.setItem(SUB_KEY, lang);
    else localStorage.removeItem(SUB_KEY);
    live.current?.player.showSubtitles(lang);
  };

  return (
    <div class="party">
      <header>
        <span class={`dot ${joined ? (online ? "ok" : "bad") : ""}`} title={online ? "connected" : "not connected"} />
        <div class="now">
          <strong>{current?.info.label ?? "watch party"}</strong>
          {current?.info.group && <span class="group">{current.info.group}</span>}
        </div>
      </header>

      <div class="layout">
        <section class="main">
          <div class="stage" ref={stageRef}>
            <style>{cueCss(subStyle)}</style>
            <video ref={videoRef} playsInline muted onClick={joined ? togglePlay : undefined} />
            {!joined && !ended && (
              <form class="overlay join" onSubmit={start}>
                <label>
                  Your name
                  <input value={name} maxLength={32} placeholder="viewer" onInput={(e) => setName(e.currentTarget.value)} />
                </label>
                <button type="submit" class="big">Tap to join</button>
              </form>
            )}
            {ended && <div class="overlay"><p class="big-text">This party has ended.</p></div>}
            {!ended && countdown > 0 && (
              <div class="overlay upnext">
                <p>Up next: <strong>{current?.info.label}</strong></p>
                <p class="big-text">{countdown}</p>
                <button onClick={() => cmd("pause")}>Cancel</button>
              </div>
            )}
            {notice && !(countdown > 0) && <div class="notice">{notice}</div>}
          </div>

          {joined && !ended && (
            <div class="controls">
              <button onClick={() => cmd("prev")} disabled={idx <= 0} title="previous">⏮</button>
              <button onClick={togglePlay} class="play" title={intent ? "pause" : "play"}>{intent ? "⏸" : "▶"}</button>
              <button onClick={() => cmd("next")} disabled={idx < 0 || idx >= entries.length - 1} title="next">⏭</button>
              <SeekBar duration={duration} position={position} allowed={allowed} buffered={buf?.complete ? duration : (buf?.buffered_to ?? 0)}
                onSeek={(pos) => cmd("seek", { pos })} />
              <span class="time">{fmtTime(position)} / {fmtTime(duration)}</span>
              {current?.info.subs?.length ? (
                <select value={subLang ?? ""} onChange={(e) => chooseSub(e.currentTarget.value || null)} title="subtitles">
                  <option value="">subs off</option>
                  {current.info.subs.map((l) => <option value={l}>{l}</option>)}
                </select>
              ) : null}
              <span class="volume">
                <button onClick={() => setMuted(!muted)} title={muted ? "unmute" : "mute"} aria-label={muted ? "unmute" : "mute"}>
                  {muted || volume === 0 ? "🔇" : volume < 0.5 ? "🔉" : "🔊"}
                </button>
                <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label="volume"
                  onInput={(e) => {
                    const v = Number(e.currentTarget.value);
                    setVolume(v);
                    setMuted(v === 0);
                  }} />
              </span>
              {current?.info.subs?.length ? (
                <button onClick={() => setSubPanel(!subPanel)} title="subtitle style" aria-label="subtitle style" aria-expanded={subPanel}>Aa</button>
              ) : null}
              <button onClick={() => (document.fullscreenElement ? document.exitFullscreen() : stageRef.current?.requestFullscreen())} title="fullscreen">⛶</button>
              {subPanel && <SubtitlePanel style={subStyle} onChange={changeSubStyle} onClose={() => setSubPanel(false)} />}
            </div>
          )}
        </section>

        <aside>
          <h2>Queue</h2>
          {entries.length === 0 && <p class="muted">Nothing queued yet.</p>}
          {groupQueue(entries).map((g) => (
            <div class="qgroup">
              {g.group && <h3>{g.group}</h3>}
              <ol>
                {g.entries.map((e) => {
                  const b = bufs.get(e.iid);
                  const status = b?.complete ? "uploaded" : b && b.buffered_to > 0 ? `uploading ${Math.floor((100 * b.buffered_to) / e.duration_s)}%` : "not uploaded yet";
                  return (
                    <li class={e.iid === state?.iid ? "current" : ""}>
                      <span class="marker">{e.iid === state?.iid ? "▶" : ""}</span>
                      <span class="label">{e.info.label}</span>
                      <span class="status">{status}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
          <h2>Watching</h2>
          <ul class="roster">
            {roster.map((v) => (
              <li><span class={`dot ${v.ok ? "ok" : "wait"}`} title={v.ok ? "ready" : "buffering"} />{v.name}</li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

/** Viewer-only subtitle look: size, colour, background, outline, height. */
function SubtitlePanel({ style, onChange, onClose }: { style: SubStyle; onChange: (p: Partial<SubStyle>) => void; onClose: () => void }) {
  return (
    <div class="subpanel" role="dialog" aria-label="subtitle style">
      <label>
        Size <input type="range" min={50} max={250} step={10} value={style.size} aria-label="subtitle size"
          onInput={(e) => onChange({ size: Number(e.currentTarget.value) })} />
        <span class="val">{style.size}%</span>
      </label>
      <div class="row">
        Colour
        {(Object.keys(SUB_COLORS) as SubColor[]).map((c) => (
          <button class={`swatch ${style.color === c ? "on" : ""}`} style={{ background: SUB_COLORS[c] }} title={c} aria-label={c}
            aria-pressed={style.color === c} onClick={() => onChange({ color: c })} />
        ))}
      </div>
      <label>
        Background <input type="range" min={0} max={1} step={0.1} value={style.background} aria-label="subtitle background"
          onInput={(e) => onChange({ background: Number(e.currentTarget.value) })} />
        <span class="val">{Math.round(style.background * 100)}%</span>
      </label>
      <label class="row">
        <input type="checkbox" checked={style.outline} onChange={(e) => onChange({ outline: e.currentTarget.checked })} /> Outline
      </label>
      <label class="row">
        <input type="checkbox" checked={style.lift !== null} aria-label="set subtitle height"
          onChange={(e) => onChange({ lift: e.currentTarget.checked ? 10 : null })} /> Set height
      </label>
      {style.lift !== null && (
        <label>
          Height <input type="range" min={0} max={45} step={1} value={style.lift} aria-label="subtitle height"
            onInput={(e) => onChange({ lift: Number(e.currentTarget.value) })} />
          <span class="val">{style.lift}%</span>
        </label>
      )}
      <div class="row">
        <button onClick={() => onChange(DEFAULT_SUB_STYLE)}>Reset</button>
        <button onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

/** Seek bar that cannot go past what the relay allows; greyed beyond the upload. */
function SeekBar(p: { duration: number; position: number; allowed: number; buffered: number; onSeek: (pos: number) => void }) {
  const [drag, setDrag] = useState<number | null>(null);
  const d = p.duration || 1;
  const v = drag ?? Math.min(p.position, d);
  const pct = (x: number) => `${Math.max(0, Math.min(100, (100 * x) / d))}%`;
  const background =
    `linear-gradient(to right, var(--accent) 0 ${pct(v)}, var(--seekable) ${pct(v)} ${pct(p.allowed)}, ` +
    `var(--margin) ${pct(p.allowed)} ${pct(p.buffered)}, var(--unloaded) ${pct(p.buffered)} 100%)`;
  const clamp = (e: Event) => {
    const el = e.currentTarget as HTMLInputElement;
    const x = Math.min(Number(el.value), p.allowed);
    el.value = String(x);
    return x;
  };
  return (
    <input type="range" class="seek" min={0} max={d} step={0.1} value={v} style={{ background }} disabled={!p.duration}
      aria-label="seek" data-allowed={p.allowed}
      onInput={(e) => setDrag(clamp(e))}
      onChange={(e) => {
        p.onSeek(clamp(e));
        setDrag(null);
      }} />
  );
}
