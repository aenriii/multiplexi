using System;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.WatchParty.Uploads;

/// <summary>Live progress of one upload job, updated by the proxy.</summary>
public sealed class UploadJob
{
    /// <summary>Initializes a new instance of the <see cref="UploadJob"/> class.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id.</param>
    public UploadJob(string pid, string iid)
    {
        Pid = pid;
        Iid = iid;
    }

    /// <summary>Gets the party id.</summary>
    public string Pid { get; }

    /// <summary>Gets the item id.</summary>
    public string Iid { get; }

    /// <summary>Gets or sets segments forwarded.</summary>
    public int Segments { get; set; }

    /// <summary>Gets or sets seconds in the last forwarded playlist.</summary>
    public double BufferedTo { get; set; }

    /// <summary>Gets or sets a value indicating whether the relay answered 507.</summary>
    public bool Blocked { get; set; }

    /// <summary>Gets or sets the first upload error.</summary>
    public string? Error { get; set; }
}

/// <summary>
/// Receives ffmpeg's PUTs on 127.0.0.1 and forwards them to the relay with the
/// API key. ffmpeg's HLS muxer never reads PUT responses: it starts the next
/// upload at once and exits 0 even if every upload failed. So requests are
/// handled strictly one at a time in arrival order, which keeps each segment
/// ahead of the playlist that lists it, throttles ffmpeg through TCP
/// backpressure, and lets the proxy record 507s and errors on the job.
/// </summary>
public sealed partial class UploadProxy : IAsyncDisposable
{
    private const int MaxBody = 32 * 1024 * 1024;

    private readonly HttpListener _listener = new();
    private readonly ConcurrentDictionary<string, UploadJob> _jobs = new();
    private readonly Func<string, string, string, byte[], CancellationToken, Task<(int Status, string Body)>> _forward;
    private readonly CancellationTokenSource _stop = new();
    private readonly HttpClient _self = new();
    private readonly Task _loop;

    /// <summary>Initializes a new instance of the <see cref="UploadProxy"/> class and starts listening.</summary>
    /// <param name="forward">Uploads (pid, iid, file, body) to the relay and returns its status.</param>
    public UploadProxy(Func<string, string, string, byte[], CancellationToken, Task<(int Status, string Body)>> forward)
    {
        _forward = forward;
        Port = FreePort();
        _listener.Prefixes.Add($"http://127.0.0.1:{Port}/");
        _listener.Start();
        _loop = Task.Run(Loop);
    }

    /// <summary>Gets the port the proxy listens on.</summary>
    public int Port { get; }

    /// <summary>Starts tracking a job; ffmpeg should upload to the returned base URL.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id.</param>
    /// <returns>Base URL and the job's progress object.</returns>
    public (string BaseUrl, UploadJob Job) Register(string pid, string iid)
    {
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        var job = new UploadJob(pid, iid);
        _jobs[token] = job;
        return ($"http://127.0.0.1:{Port}/{token}", job);
    }

    /// <summary>Stops forwarding for a job; anything it still sends is dropped.</summary>
    /// <param name="baseUrl">Base URL from <see cref="Register"/>.</param>
    public void Unregister(string baseUrl) => _jobs.TryRemove(baseUrl[(baseUrl.LastIndexOf('/') + 1)..], out _);

    /// <summary>Returns once every upload that reached the proxy before this call has been forwarded.</summary>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task Flush(CancellationToken ct)
    {
        using var res = await _self.GetAsync(new Uri($"http://127.0.0.1:{Port}/flush"), ct).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync().ConfigureAwait(false);
        _listener.Close();
        try
        {
            await _loop.ConfigureAwait(false);
        }
        catch (Exception)
        {
        }

        _stop.Dispose();
        _self.Dispose();
    }

    private static int FreePort()
    {
        var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        var port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }

    private async Task Loop()
    {
        while (!_stop.IsCancellationRequested)
        {
            HttpListenerContext ctx;
            try
            {
                ctx = await _listener.GetContextAsync().ConfigureAwait(false);
            }
            catch (Exception) when (_stop.IsCancellationRequested)
            {
                return;
            }
            catch (HttpListenerException)
            {
                continue;
            }

            try
            {
                // Deliberately awaited: one request at a time.
                await Handle(ctx).ConfigureAwait(false);
            }
            catch (Exception)
            {
                // ffmpeg hung up without reading the reply, as it always does.
            }
            finally
            {
                try
                {
                    ctx.Response.Close();
                }
                catch (Exception)
                {
                }
            }
        }
    }

    private async Task Handle(HttpListenerContext ctx)
    {
        var req = ctx.Request;
        if (req.HttpMethod == "GET")
        {
            ctx.Response.StatusCode = 204;
            return;
        }

        var parts = (req.Url?.AbsolutePath ?? string.Empty).Trim('/').Split('/');
        var body = await ReadBody(req.InputStream).ConfigureAwait(false);
        if (req.HttpMethod != "PUT" || parts.Length != 2 || !_jobs.TryGetValue(parts[0], out var job) || !FileName().IsMatch(parts[1]) || body is null)
        {
            ctx.Response.StatusCode = body is null ? 413 : 404;
            return;
        }

        if (job.Blocked || job.Error is not null)
        {
            ctx.Response.StatusCode = 409; // job is being stopped; drop what ffmpeg still sends
            return;
        }

        var file = parts[1];
        var (status, text) = await _forward(job.Pid, job.Iid, file, body, _stop.Token).ConfigureAwait(false);
        if (status == 507)
        {
            job.Blocked = true;
        }
        else if (status >= 300)
        {
            job.Error ??= $"{file}: {status} {(text.Length > 120 ? text[..120] : text).Trim()}";
        }
        else if (file.EndsWith(".ts", StringComparison.Ordinal))
        {
            job.Segments++;
        }
        else if (file == "index.m3u8")
        {
            var total = 0.0;
            foreach (Match m in ExtInf().Matches(Encoding.UTF8.GetString(body)))
            {
                total += double.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
            }

            job.BufferedTo = total;
        }

        ctx.Response.StatusCode = status;
    }

    private static async Task<byte[]?> ReadBody(Stream input)
    {
        using var ms = new MemoryStream();
        var buf = new byte[81920];
        int n;
        while ((n = await input.ReadAsync(buf).ConfigureAwait(false)) > 0)
        {
            if (ms.Length + n > MaxBody)
            {
                return null;
            }

            ms.Write(buf, 0, n);
        }

        return ms.ToArray();
    }

    [GeneratedRegex(@"^(index\.m3u8|seg_\d{1,6}\.ts)$")]
    private static partial Regex FileName();

    [GeneratedRegex(@"#EXTINF:([0-9.]+)")]
    private static partial Regex ExtInf();
}
