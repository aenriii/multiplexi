using System;
using System.Security.Cryptography;
using System.Text;

namespace Jellyfin.Plugin.WatchParty.Crypto;

/// <summary>
/// Party key derivation and blob encryption. Must match tools/vectors.json,
/// the web app's crypto.ts and multiplexi.py byte for byte.
/// </summary>
public static class PartyCrypto
{
    private const int NonceSize = 12;
    private const int TagSize = 16;

    /// <summary>16-byte AES-128 HLS key for one item.</summary>
    public static byte[] DeriveItemKey(byte[] k, string pid, string iid) =>
        HKDF.DeriveKey(HashAlgorithmName.SHA256, k, 16, Encoding.UTF8.GetBytes(pid), Encoding.UTF8.GetBytes($"wp/v1/item/{iid}"));

    /// <summary>32-byte AES-256-GCM key for queue metadata and subtitles.</summary>
    public static byte[] DeriveMetaKey(byte[] k, string pid) =>
        HKDF.DeriveKey(HashAlgorithmName.SHA256, k, 32, Encoding.UTF8.GetBytes(pid), Encoding.UTF8.GetBytes("wp/v1/meta"));

    /// <summary>Encrypts to base64url(nonce || ciphertext || tag). <paramref name="nonce"/> is only for tests.</summary>
    public static string SealBlob(byte[] metaKey, ReadOnlySpan<byte> plaintext, byte[]? nonce = null)
    {
        nonce ??= RandomNumberGenerator.GetBytes(NonceSize);
        var output = new byte[NonceSize + plaintext.Length + TagSize];
        nonce.CopyTo(output, 0);
        using var aes = new AesGcm(metaKey, TagSize);
        aes.Encrypt(nonce, plaintext, output.AsSpan(NonceSize, plaintext.Length), output.AsSpan(NonceSize + plaintext.Length));
        return Base64UrlEncode(output);
    }

    public static byte[] OpenBlob(byte[] metaKey, string blob)
    {
        var b = Base64UrlDecode(blob);
        if (b.Length < NonceSize + TagSize)
        {
            throw new CryptographicException("blob too short");
        }

        var ctLen = b.Length - NonceSize - TagSize;
        var plaintext = new byte[ctLen];
        using var aes = new AesGcm(metaKey, TagSize);
        aes.Decrypt(b.AsSpan(0, NonceSize), b.AsSpan(NonceSize, ctLen), b.AsSpan(NonceSize + ctLen), plaintext);
        return plaintext;
    }

    public static string Base64UrlEncode(ReadOnlySpan<byte> data) =>
        Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] Base64UrlDecode(string s)
    {
        var b64 = s.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(b64.PadRight((b64.Length + 3) / 4 * 4, '='));
    }
}
