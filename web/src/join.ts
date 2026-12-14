// Reads the party id from the path and the key from the #k= fragment. The key
// is kept in sessionStorage (so a reload still works) and the fragment is
// stripped from the address bar straight away.

import { b64uDecode, type Bytes } from "./crypto";

export const PID_RE = /^p_[a-z2-7]{26}$/;
export const IID_RE = /^i_[a-z2-7]{16}$/;

export type Joined = { ok: true; pid: string; k: Bytes };
export type JoinError = { ok: false; error: "no_party" | "no_key" | "bad_key" };

const storageKey = (pid: string) => `wp:k:${pid}`;

function decodeKey(s: string | null | undefined): Bytes | null {
  if (!s || !/^[A-Za-z0-9_-]{43}$/.test(s)) return null;
  try {
    const k = b64uDecode(s);
    return k.length === 32 ? k : null;
  } catch {
    return null;
  }
}

export function readJoin(loc: Pick<Location, "pathname" | "search" | "hash">, history: Pick<History, "replaceState">, session: Storage): Joined | JoinError {
  const m = /^\/p\/([^/]+)\/?$/.exec(loc.pathname);
  const pid = m?.[1];
  if (!pid || !PID_RE.test(pid)) return { ok: false, error: "no_party" };

  const fromHash = new URLSearchParams(loc.hash.replace(/^#/, "")).get("k");
  if (loc.hash) history.replaceState(null, "", loc.pathname + loc.search);
  if (fromHash !== null) {
    const k = decodeKey(fromHash);
    if (!k) return { ok: false, error: "bad_key" };
    session.setItem(storageKey(pid), fromHash);
    return { ok: true, pid, k };
  }
  const k = decodeKey(session.getItem(storageKey(pid)));
  return k ? { ok: true, pid, k } : { ok: false, error: "no_key" };
}
