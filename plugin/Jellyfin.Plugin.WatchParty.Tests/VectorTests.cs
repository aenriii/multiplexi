using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Jellyfin.Plugin.WatchParty.Crypto;
using Xunit;

namespace Jellyfin.Plugin.WatchParty.Tests;

public class VectorTests
{
    private static readonly JsonElement Vectors =
        JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "vectors.json"))).RootElement;

    private static string Hex(byte[] b) => Convert.ToHexString(b).ToLowerInvariant();

    [Fact]
    public void Rfc5869Case1()
    {
        var r = Vectors.GetProperty("rfc5869");
        var okm = HKDF.DeriveKey(
            HashAlgorithmName.SHA256,
            Convert.FromHexString(r.GetProperty("ikm_hex").GetString()!),
            r.GetProperty("length").GetInt32(),
            Convert.FromHexString(r.GetProperty("salt_hex").GetString()!),
            Convert.FromHexString(r.GetProperty("info_hex").GetString()!));
        Assert.Equal(r.GetProperty("okm_hex").GetString(), Hex(okm));
    }

    [Fact]
    public void ItemAndMetaKeys()
    {
        foreach (var v in Vectors.GetProperty("hkdf").EnumerateArray())
        {
            var pid = v.GetProperty("pid").GetString()!;
            var k = PartyCrypto.Base64UrlDecode(v.GetProperty("k").GetString()!);
            Assert.Equal(v.GetProperty("meta_key_hex").GetString(), Hex(PartyCrypto.DeriveMetaKey(k, pid)));
            foreach (var item in v.GetProperty("items").EnumerateArray())
            {
                Assert.Equal(item.GetProperty("key_hex").GetString(), Hex(PartyCrypto.DeriveItemKey(k, pid, item.GetProperty("iid").GetString()!)));
            }
        }
    }

    [Fact]
    public void Blobs()
    {
        foreach (var v in Vectors.GetProperty("blobs").EnumerateArray())
        {
            var mk = PartyCrypto.DeriveMetaKey(PartyCrypto.Base64UrlDecode(v.GetProperty("k").GetString()!), v.GetProperty("pid").GetString()!);
            var plaintext = v.GetProperty("plaintext").GetString()!;
            var blob = v.GetProperty("blob").GetString()!;
            Assert.Equal(plaintext, Encoding.UTF8.GetString(PartyCrypto.OpenBlob(mk, blob)));
            Assert.Equal(blob, PartyCrypto.SealBlob(mk, Encoding.UTF8.GetBytes(plaintext), Convert.FromHexString(v.GetProperty("nonce_hex").GetString()!)));
        }
    }

    [Fact]
    public void TamperedBlobFails()
    {
        var v = Vectors.GetProperty("blobs")[0];
        var mk = PartyCrypto.DeriveMetaKey(PartyCrypto.Base64UrlDecode(v.GetProperty("k").GetString()!), v.GetProperty("pid").GetString()!);
        var raw = PartyCrypto.Base64UrlDecode(v.GetProperty("blob").GetString()!);
        raw[^1] ^= 1;
        Assert.ThrowsAny<CryptographicException>(() => PartyCrypto.OpenBlob(mk, PartyCrypto.Base64UrlEncode(raw)));
    }
}
