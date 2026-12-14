// Party key derivation and blob encryption. Must match tools/vectors.json,
// the plugin's PartyCrypto.cs and multiplexi.py byte for byte.

export type Bytes = Uint8Array<ArrayBuffer>;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64uDecode(s: string): Bytes {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64uEncode(b: Bytes): string {
  let bin = "";
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hkdf(ikm: Bytes, salt: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, length * 8);
  return new Uint8Array(bits);
}

/** 16-byte AES-128 HLS key for one item. */
export function deriveItemKey(k: Bytes, pid: string, iid: string): Promise<Bytes> {
  return hkdf(k, enc.encode(pid), enc.encode(`wp/v1/item/${iid}`), 16);
}

/** AES-256-GCM key for queue metadata and subtitles. */
export async function deriveMetaKey(k: Bytes, pid: string): Promise<CryptoKey> {
  const raw = await hkdf(k, enc.encode(pid), enc.encode("wp/v1/meta"), 32);
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** base64url(nonce || ciphertext || tag). `nonce` is only for tests. */
export async function sealBlob(key: CryptoKey, plaintext: Bytes, nonce?: Bytes): Promise<string> {
  const iv = nonce ?? crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64uEncode(out);
}

export async function openBlob(key: CryptoKey, blob: string): Promise<Bytes> {
  const b = b64uDecode(blob);
  if (b.length < 28) throw new Error("blob too short");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, key, b.subarray(12));
  return new Uint8Array(pt);
}

export async function openBlobText(key: CryptoKey, blob: string): Promise<string> {
  return dec.decode(await openBlob(key, blob));
}
