using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.WatchParty.Relay;

/// <summary>A non-2xx answer from the relay.</summary>
public sealed class RelayException : Exception
{
    /// <summary>Initializes a new instance of the <see cref="RelayException"/> class.</summary>
    /// <param name="status">HTTP status.</param>
    /// <param name="body">Response body.</param>
    public RelayException(int status, string body)
        : base($"relay returned {status}: {(body.Length > 200 ? body[..200] : body).Trim()}")
    {
        Status = status;
    }

    /// <summary>Gets the HTTP status.</summary>
    public int Status { get; }
}

/// <summary>GET /v1/p/{pid} response.</summary>
public sealed class RelayStatus
{
    /// <summary>Gets or sets bytes stored.</summary>
    [JsonPropertyName("bytes_used")]
    public long BytesUsed { get; set; }

    /// <summary>Gets or sets the storage cap.</summary>
    [JsonPropertyName("max_bytes")]
    public long MaxBytes { get; set; }

    /// <summary>Gets or sets the item viewers are on.</summary>
    [JsonPropertyName("current_iid")]
    public string? CurrentIid { get; set; }

    /// <summary>Gets or sets per-item upload state.</summary>
    [JsonPropertyName("items")]
    public List<RelayItem> Items { get; set; } = new();
}

/// <summary>One item in <see cref="RelayStatus"/>.</summary>
public sealed class RelayItem
{
    /// <summary>Gets or sets the item id.</summary>
    [JsonPropertyName("iid")]
    public string Iid { get; set; } = string.Empty;

    /// <summary>Gets or sets seconds uploaded.</summary>
    [JsonPropertyName("buffered_to")]
    public double BufferedTo { get; set; }

    /// <summary>Gets or sets a value indicating whether the upload finished.</summary>
    [JsonPropertyName("complete")]
    public bool Complete { get; set; }

    /// <summary>Gets or sets bytes stored for it.</summary>
    [JsonPropertyName("bytes")]
    public long Bytes { get; set; }
}

/// <summary>One relay queue entry.</summary>
public sealed record RelayQueueItem(
    [property: JsonPropertyName("iid")] string Iid,
    [property: JsonPropertyName("meta")] string Meta,
    [property: JsonPropertyName("duration_s")] double DurationS);

/// <summary>Host API client for the relay.</summary>
public sealed class RelayClient
{
    /// <summary>Named HttpClient.</summary>
    public const string HttpClientName = "WatchPartyRelay";

    private readonly IHttpClientFactory _http;
    private readonly Func<(string Url, string Key)> _settings;

    /// <summary>Initializes a new instance of the <see cref="RelayClient"/> class.</summary>
    /// <param name="http">HttpClient factory.</param>
    /// <param name="settings">Current relay URL and API key.</param>
    public RelayClient(IHttpClientFactory http, Func<(string Url, string Key)> settings)
    {
        _http = http;
        _settings = settings;
    }

    /// <summary>Gets a value indicating whether the relay URL and key are set.</summary>
    public bool Configured
    {
        get
        {
            var (url, key) = _settings();
            return !string.IsNullOrWhiteSpace(url) && !string.IsNullOrWhiteSpace(key);
        }
    }

    /// <summary>Gets the relay base URL without a trailing slash.</summary>
    public string BaseUrl => _settings().Url.TrimEnd('/');

    /// <summary>Creates or updates a party.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="endsAt">End time, unix ms.</param>
    /// <param name="autoadvance">Auto-advance.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public Task PutParty(string pid, long endsAt, bool autoadvance, CancellationToken ct) =>
        Send(HttpMethod.Put, $"/v1/p/{pid}", JsonContent.Create(new Dictionary<string, object> { ["ends_at"] = endsAt, ["autoadvance"] = autoadvance }), ct);

    /// <summary>Replaces the relay queue.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="items">Queue in play order.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public Task PutQueue(string pid, IReadOnlyList<RelayQueueItem> items, CancellationToken ct) =>
        Send(HttpMethod.Put, $"/v1/p/{pid}/queue", JsonContent.Create(items), ct);

    /// <summary>Ends a party; a party the relay no longer knows counts as ended.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task End(string pid, CancellationToken ct)
    {
        try
        {
            await Send(HttpMethod.Post, $"/v1/p/{pid}/end", null, ct).ConfigureAwait(false);
        }
        catch (RelayException e) when (e.Status == 404)
        {
        }
    }

    /// <summary>Reads party status.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>The status, or null if the relay has no such party.</returns>
    public async Task<RelayStatus?> Status(string pid, CancellationToken ct)
    {
        using var res = await Request(HttpMethod.Get, $"/v1/p/{pid}", null, ct).ConfigureAwait(false);
        if (res.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }

        await EnsureOk(res, ct).ConfigureAwait(false);
        return await res.Content.ReadFromJsonAsync<RelayStatus>(ct).ConfigureAwait(false);
    }

    /// <summary>Uploads one file; returns the status instead of throwing.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id.</param>
    /// <param name="file">File name.</param>
    /// <param name="body">Content.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>HTTP status and body.</returns>
    public async Task<(int Status, string Body)> PutFile(string pid, string iid, string file, byte[] body, CancellationToken ct)
    {
        using var res = await Request(HttpMethod.Put, $"/v1/p/{pid}/i/{iid}/{file}", new ByteArrayContent(body), ct).ConfigureAwait(false);
        return ((int)res.StatusCode, await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
    }

    private async Task Send(HttpMethod method, string path, HttpContent? content, CancellationToken ct)
    {
        using var res = await Request(method, path, content, ct).ConfigureAwait(false);
        await EnsureOk(res, ct).ConfigureAwait(false);
    }

    private async Task<HttpResponseMessage> Request(HttpMethod method, string path, HttpContent? content, CancellationToken ct)
    {
        var (url, key) = _settings();
        if (string.IsNullOrWhiteSpace(url) || string.IsNullOrWhiteSpace(key))
        {
            throw new InvalidOperationException("Watch Party: set the relay URL and host API key in the plugin settings");
        }

        using var req = new HttpRequestMessage(method, url.TrimEnd('/') + path) { Content = content };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key.Trim());
        return await _http.CreateClient(HttpClientName).SendAsync(req, ct).ConfigureAwait(false);
    }

    private static async Task EnsureOk(HttpResponseMessage res, CancellationToken ct)
    {
        if (!res.IsSuccessStatusCode)
        {
            throw new RelayException((int)res.StatusCode, await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        }
    }
}
