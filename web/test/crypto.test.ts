import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { b64uDecode, deriveItemKey, deriveMetaKey, hkdf, openBlobText, sealBlob } from "../src/crypto";

const vectors = JSON.parse(readFileSync(new URL("../../tools/vectors.json", import.meta.url), "utf8"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

describe("shared vectors", () => {
  it("RFC 5869 case 1", async () => {
    const r = vectors.rfc5869;
    expect(hex(await hkdf(unhex(r.ikm_hex), unhex(r.salt_hex), unhex(r.info_hex), r.length))).toBe(r.okm_hex);
  });

  for (const v of vectors.hkdf) {
    it(`item keys for ${v.pid}`, async () => {
      for (const item of v.items) {
        expect(hex(await deriveItemKey(b64uDecode(v.k), v.pid, item.iid))).toBe(item.key_hex);
      }
      const enc = new TextEncoder();
      const meta = await hkdf(b64uDecode(v.k), enc.encode(v.pid), enc.encode("wp/v1/meta"), 32);
      expect(hex(meta)).toBe(v.meta_key_hex);
    });
  }

  it("meta keys (via blob round trip)", async () => {
    for (const v of vectors.blobs) {
      const key = await deriveMetaKey(b64uDecode(v.k), v.pid);
      expect(await openBlobText(key, v.blob)).toBe(v.plaintext);
      expect(await sealBlob(key, new TextEncoder().encode(v.plaintext), unhex(v.nonce_hex))).toBe(v.blob);
    }
  });

  it("rejects a tampered blob", async () => {
    const v = vectors.blobs[0];
    const key = await deriveMetaKey(b64uDecode(v.k), v.pid);
    const bad = (v.blob[20] === "A" ? "B" : "A");
    await expect(openBlobText(key, v.blob.slice(0, 20) + bad + v.blob.slice(21))).rejects.toThrow();
  });
});
