// HTTP API for the relay. Host endpoints need the HOST_API_KEY bearer token;
// viewer endpoints are gated only by knowing the pid. Everything stored is
// ciphertext; this Worker never sees a key.

import { Party, type QueueItem } from "./party";
import { parsePlaylist } from "./playlist";

export { Party };

export const PID = /^p_[a-z2-7]{26}$/;
export const IID = /^i_[a-z2-7]{16}$/;
export const FILE = /^(index\.m3u8|init\.mp4|seg_\d{1,6}\.(m4s|ts)|sub_[a-z]{2,3}\.vtt\.enc)$/;

const MAX_BODY = 32 * 1024 * 1024;
const MAX_QUEUE = 50;
const MAX_META = 4096;
const DEFAULT_MAX_BYTES = 8_000_000_000;
// R2's lifecycle rule deletes objects after 2 days, so a party can't outlive that.
const MAX_PARTY_MS = 48 * 3600 * 1000;

const CONTENT_TYPES: Record<string, string> = {
  m3u8: "application/vnd.apple.mpegurl",
  ts: "video/mp2t",
  m4s: "video/iso.segment",
  mp4: "video/mp4",
  enc: "application/octet-stream",
};

const text = (status: number, body = "") => new Response(body, { status, headers: { "Content-Type": "text/plain" } });
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function party(env: Env, pid: string): DurableObjectStub<Party> {
  return env.PARTY.get(env.PARTY.idFromName(pid));
}

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

/** Constant-time bearer check; hashing first makes the comparison length-independent. */
export async function isHost(req: Request, env: Env): Promise<boolean> {
  const m = /^Bearer (\S+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!m || !env.HOST_API_KEY) return false;
  const [a, b] = await Promise.all([sha256(m[1]), sha256(env.HOST_API_KEY)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/** Reads a request body, giving up once it passes `max` bytes. */
async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function readJson(req: Request): Promise<unknown> {
  const body = await readCapped(req.body, 256 * 1024);
  if (!body) throw new Error("body too large");
  return JSON.parse(new TextDecoder().decode(body));
}

async function putParty(req: Request, env: Env, pid: string): Promise<Response> {
  let body: any;
  try {
    body = await readJson(req);
  } catch {
    return text(400, "bad json");
  }
  const now = Date.now();
  const { ends_at, autoadvance = true, max_bytes = DEFAULT_MAX_BYTES } = body ?? {};
  if (!Number.isSafeInteger(ends_at) || ends_at <= now || ends_at > now + MAX_PARTY_MS) {
    return text(400, "ends_at must be unix ms, in the future and at most 48 h away");
  }
  if (typeof autoadvance !== "boolean") return text(400, "autoadvance must be a boolean");
  if (!Number.isSafeInteger(max_bytes) || max_bytes <= 0 || max_bytes > 10_000_000_000) {
    return text(400, "max_bytes must be a positive integer up to 10 GB");
  }
  return json(await party(env, pid).configure({ pid, ends_at, autoadvance, max_bytes }));
}

async function putQueue(req: Request, env: Env, pid: string): Promise<Response> {
  let body: unknown;
  try {
    body = await readJson(req);
  } catch {
    return text(400, "bad json");
  }
  if (!Array.isArray(body) || body.length > MAX_QUEUE) return text(400, `queue must be an array of at most ${MAX_QUEUE}`);
  const items: QueueItem[] = [];
  const seen = new Set<string>();
  for (const it of body) {
    const { iid, meta, duration_s } = it ?? {};
    if (typeof iid !== "string" || !IID.test(iid) || seen.has(iid)) return text(400, "bad or duplicate iid");
    if (typeof meta !== "string" || meta.length > MAX_META || !/^[A-Za-z0-9_-]+$/.test(meta)) return text(400, "bad meta");
    if (typeof duration_s !== "number" || !(duration_s > 0) || duration_s > 86400) return text(400, "bad duration_s");
    seen.add(iid);
    items.push({ iid, meta, duration_s });
  }
  const r = await party(env, pid).setQueue(items);
  return r === "no_party" ? text(404, "no such party") : text(204);
}

async function putFile(req: Request, env: Env, pid: string, iid: string, file: string): Promise<Response> {
  const declared = Number(req.headers.get("Content-Length"));
  if (declared > MAX_BODY) return text(413, "body over 32 MiB");
  // ffmpeg uploads chunked, so the length is usually unknown until the body is read.
  const body = await readCapped(req.body, MAX_BODY);
  if (!body) return text(413, "body over 32 MiB");

  let playlist: ReturnType<typeof parsePlaylist> | undefined;
  if (file === "index.m3u8") {
    playlist = parsePlaylist(new TextDecoder().decode(body), iid);
    if (!playlist.ok) return text(400, `bad playlist: ${playlist.error}`);
  }

  const stub = party(env, pid);
  const key = `${pid}/${iid}/${file}`;
  const r = await stub.reserve(iid, key, body.byteLength);
  if (r === "no_party") return text(404, "no such party");
  if (r === "no_item") return text(409, "item not in queue");
  if (r === "full") return text(507, "party storage full");

  const ext = file.slice(file.lastIndexOf(".") + 1);
  try {
    await env.MEDIA.put(key, body, { httpMetadata: { contentType: CONTENT_TYPES[ext] } });
  } catch (e) {
    await stub.release(key);
    throw e;
  }
  if (playlist?.ok) await stub.reportPlaylist(iid, playlist.buffered_to, playlist.complete);
  return text(201);
}

async function getFile(req: Request, env: Env, key: string, file: string): Promise<Response> {
  const obj = await env.MEDIA.get(key, { range: req.headers, onlyIf: req.headers });
  if (!obj) return text(404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", file.endsWith(".m3u8") ? "no-store" : "private, max-age=3600");
  if (!("body" in obj)) return new Response(null, { status: 304, headers });

  let status = 200;
  const range = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && req.headers.has("Range")) {
    const start = range.suffix !== undefined ? obj.size - range.suffix : (range.offset ?? 0);
    const length = range.suffix ?? range.length ?? obj.size - start;
    headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
    status = 206;
  } else {
    headers.set("Content-Length", String(obj.size));
  }
  return new Response(req.method === "HEAD" ? null : obj.body, { status, headers });
}

async function api(req: Request, env: Env, parts: string[]): Promise<Response> {
  // parts: ["v1", "p", pid, ...rest]
  if (parts[0] !== "v1" || parts[1] !== "p" || parts.length < 3) return text(404);
  const [, , pid, ...rest] = parts;
  const m = req.method;
  const route = rest.length === 0 ? "party" : rest.length === 1 ? rest[0] : rest.length === 3 && rest[0] === "i" ? "file" : "";

  // Viewer endpoints.
  if (route === "ws" && m === "GET") {
    if (!PID.test(pid)) return text(400, "bad pid");
    return party(env, pid).fetch(req);
  }
  if (route === "file" && (m === "GET" || m === "HEAD")) {
    const [, iid, file] = rest;
    if (!PID.test(pid) || !IID.test(iid) || !FILE.test(file)) return text(400, "bad path");
    return getFile(req, env, `${pid}/${iid}/${file}`, file);
  }

  // Host endpoints.
  const host =
    (route === "party" && (m === "PUT" || m === "GET")) ||
    (route === "queue" && m === "PUT") ||
    (route === "end" && m === "POST") ||
    (route === "file" && m === "PUT");
  if (!host) return text(["party", "queue", "end", "ws", "file"].includes(route) ? 405 : 404);
  if (!(await isHost(req, env))) return text(401, "unauthorized");
  if (!PID.test(pid)) return text(400, "bad pid");

  switch (route) {
    case "party": {
      if (m === "PUT") return putParty(req, env, pid);
      const status = await party(env, pid).status();
      return status ? json(status) : text(404, "no such party");
    }
    case "queue":
      return putQueue(req, env, pid);
    case "end":
      await party(env, pid).end();
      return text(204);
    default: {
      const [, iid, file] = rest;
      if (!IID.test(iid) || !FILE.test(file)) return text(400, "bad path");
      return putFile(req, env, pid, iid, file);
    }
  }
}

export default {
  async fetch(req, env): Promise<Response> {
    // Split the raw path: no decoding, so %2F or %2E can never become separators.
    const path = new URL(req.url).pathname;
    if (path === "/v1" || path.startsWith("/v1/")) return api(req, env, path.slice(1).split("/"));
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
