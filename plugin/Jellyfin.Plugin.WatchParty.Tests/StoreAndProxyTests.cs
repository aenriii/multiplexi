using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Uploads;
using Xunit;

namespace Jellyfin.Plugin.WatchParty.Tests;

public sealed class StoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "wp-store-" + Guid.NewGuid().ToString("N"));

    public void Dispose() => Directory.Delete(_dir, true);

    [Fact]
    public void KeyIsPrivateAndDeletedWithTheParty()
    {
        var store = new PartyStore(_dir);
        var pid = Ids.NewPid();
        store.Add(new PartyState { Pid = pid, EndsAt = 1, CreatedAt = 1 }, new byte[32]);
        var keyPath = Path.Combine(_dir, pid + ".key");
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(keyPath));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Combine(_dir, pid + ".json")));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(_dir));
        Assert.Equal(new byte[32], store.GetKey(pid));

        store.Delete(pid);
        Assert.False(File.Exists(keyPath));
        Assert.Null(store.GetKey(pid));
        Assert.Empty(Directory.GetFiles(_dir));
    }

    [Fact]
    public void ReloadsFromDiskAndReturnsCopies()
    {
        var store = new PartyStore(_dir);
        var pid = Ids.NewPid();
        store.Add(new PartyState { Pid = pid, CreatedAt = 5 }, new byte[32]);
        store.Update(pid, p =>
        {
            p.Items.Add(new PartyItem { Iid = Ids.NewIid(), Meta = new ItemMeta { Label = "S01E01" } });
            return true;
        });
        var copy = store.Get(pid)!;
        copy.Items.Clear();
        Assert.Single(store.Get(pid)!.Items);
        Assert.Equal("S01E01", new PartyStore(_dir).Get(pid)!.Items[0].Meta.Label);
    }

    [Fact]
    public void RejectsPathTricks()
    {
        Assert.Throws<ArgumentException>(() => new PartyStore(_dir).GetKey("../../etc/passwd"));
        Assert.True(Ids.IsPid(Ids.NewPid()));
        Assert.True(Ids.IsIid(Ids.NewIid()));
        Assert.False(Ids.IsPid("p_AAAAAAAAAAAAAAAAAAAAAAAAAA"));
    }
}

public sealed class UploadProxyTests
{
    /// <summary>A PUT the way ffmpeg sends it: chunked, and it never waits for the reply.</summary>
    private static async Task FfmpegPut(string url, byte[] body)
    {
        var uri = new Uri(url);
        using var tcp = new TcpClient();
        await tcp.ConnectAsync(uri.Host, uri.Port);
        var s = tcp.GetStream();
        var head = $"PUT {uri.AbsolutePath} HTTP/1.1\r\nHost: {uri.Host}:{uri.Port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        await s.WriteAsync(Encoding.ASCII.GetBytes(head));
        await s.WriteAsync(Encoding.ASCII.GetBytes($"{body.Length:x}\r\n"));
        await s.WriteAsync(body);
        await s.WriteAsync(Encoding.ASCII.GetBytes("\r\n0\r\n\r\n"));
        await s.FlushAsync();
        tcp.Client.Shutdown(SocketShutdown.Send);
    }

    private static byte[] Playlist(int n) => Encoding.UTF8.GetBytes("#EXTM3U\n" + string.Concat(Enumerable.Range(0, n).Select(i => $"#EXTINF:4.000000,\nseg_{i:000000}.ts\n")));

    [Fact]
    public async Task ForwardsInOrderAndFlushWaitsForAll()
    {
        var seen = new ConcurrentQueue<string>();
        await using var proxy = new UploadProxy(async (pid, iid, file, body, ct) =>
        {
            await Task.Delay(50, ct); // a slow relay
            seen.Enqueue($"{pid}/{iid}/{file}:{body.Length}");
            return (201, string.Empty);
        });
        var (url, job) = proxy.Register("p_x", "i_y");
        var expected = new List<string>();
        for (var i = 0; i < 4; i++)
        {
            var seg = new byte[100_000 + i];
            await FfmpegPut($"{url}/seg_{i:000000}.ts", seg);
            await FfmpegPut($"{url}/index.m3u8", Playlist(i + 1));
            expected.Add($"p_x/i_y/seg_{i:000000}.ts:{seg.Length}");
            expected.Add($"p_x/i_y/index.m3u8:{Playlist(i + 1).Length}");
        }

        // ffmpeg has "finished" long before the slow relay has everything.
        Assert.True(seen.Count < expected.Count);
        await proxy.Flush(CancellationToken.None);
        Assert.Equal(expected, seen.ToList());
        Assert.Equal(4, job.Segments);
        Assert.Equal(16.0, job.BufferedTo);
    }

    [Fact]
    public async Task Records507AndDropsTheRest()
    {
        var calls = 0;
        await using var proxy = new UploadProxy((pid, iid, file, body, ct) =>
        {
            calls++;
            return Task.FromResult(calls == 2 ? (507, "full") : (201, string.Empty));
        });
        var (url, job) = proxy.Register("p_x", "i_y");
        for (var i = 0; i < 4; i++)
        {
            await FfmpegPut($"{url}/seg_{i:000000}.ts", new byte[10]);
        }

        await proxy.Flush(CancellationToken.None);
        Assert.True(job.Blocked);
        Assert.Equal(2, calls);
        Assert.Equal(1, job.Segments);
    }

    [Fact]
    public async Task RecordsErrorsAndIgnoresUnknownJobsAndFiles()
    {
        var calls = 0;
        await using var proxy = new UploadProxy((pid, iid, file, body, ct) =>
        {
            calls++;
            return Task.FromResult((400, "bad playlist"));
        });
        var (url, job) = proxy.Register("p_x", "i_y");
        await FfmpegPut($"{url.Replace(url.Split('/')[^1], "nottoken", StringComparison.Ordinal)}/seg_000000.ts", new byte[1]);
        await FfmpegPut($"{url}/evil.sh", new byte[1]);
        await FfmpegPut($"{url}/index.m3u8", Playlist(1));
        await proxy.Flush(CancellationToken.None);
        Assert.Equal(1, calls);
        Assert.StartsWith("index.m3u8: 400 bad playlist", job.Error, StringComparison.Ordinal);

        proxy.Unregister(url);
        var (url2, _) = proxy.Register("p_x", "i_z");
        await FfmpegPut($"{url}/seg_000001.ts", new byte[1]);
        await proxy.Flush(CancellationToken.None);
        Assert.Equal(1, calls);
        Assert.NotEqual(url, url2);
    }
}
