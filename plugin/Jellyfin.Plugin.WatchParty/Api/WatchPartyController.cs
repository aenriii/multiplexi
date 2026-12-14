using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Queueing;
using Jellyfin.Plugin.WatchParty.Relay;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WatchParty.Api;

/// <summary>Host endpoints. Jellyfin administrators only.</summary>
[ApiController]
[Route("WatchParty")]
[Authorize(Policy = Policies.RequiresElevation)]
[Produces("application/json")]
public class WatchPartyController : ControllerBase
{
    private readonly PartyManager _manager;
    private readonly RelayClient _relay;

    /// <summary>Initializes a new instance of the <see cref="WatchPartyController"/> class.</summary>
    /// <param name="manager">Party manager.</param>
    /// <param name="relay">Relay client.</param>
    public WatchPartyController(PartyManager manager, RelayClient relay)
    {
        _manager = manager;
        _relay = relay;
    }

    /// <summary>Creates a party and registers it on the relay.</summary>
    /// <param name="body">Request.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>pid and join link.</returns>
    [HttpPost]
    public Task<ActionResult<CreateResponse>> Create([FromBody] CreateRequest body, CancellationToken ct) => Guard<CreateResponse>(async () =>
    {
        var (pid, url) = await _manager.Create(body.EndsAt, body.Autoadvance ?? true, ct).ConfigureAwait(false);
        return new CreateResponse(pid, url);
    });

    /// <summary>Lists active parties.</summary>
    /// <returns>Parties.</returns>
    [HttpGet]
    public ActionResult<IEnumerable<PartySummary>> List() =>
        Ok(_manager.Store.List().Select(p => new PartySummary(p.Pid, p.EndsAt, p.Items.Count, _manager.JoinUrl(p.Pid))));

    /// <summary>Queue with job state and relay usage.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>Party details.</returns>
    [HttpGet("{pid}")]
    public Task<ActionResult<PartyDetails>> Get([FromRoute] string pid, CancellationToken ct) => Guard<PartyDetails>(async () =>
    {
        var party = Ids.IsPid(pid) ? _manager.Store.Get(pid) : null;
        if (party is null)
        {
            throw new QueueException(404, "no such party");
        }

        RelayStatus? status = null;
        string? relayError = null;
        try
        {
            status = await _relay.Status(pid, ct).ConfigureAwait(false);
        }
        catch (Exception e) when (e is RelayException or System.Net.Http.HttpRequestException or InvalidOperationException)
        {
            relayError = e.Message;
        }

        var remote = status?.Items.ToDictionary(i => i.Iid) ?? new Dictionary<string, RelayItem>();
        return new PartyDetails(
            pid,
            party.EndsAt,
            party.Autoadvance,
            _manager.JoinUrl(pid),
            status is null ? null : new RelayUsage(status.BytesUsed, status.MaxBytes, status.CurrentIid),
            relayError,
            party.Items.Select(i => new ItemDetails(
                i.Iid, i.ItemId, i.Meta.Title, i.Meta.Group, i.Meta.Label, i.DurationS, i.Mode, i.AudioLang, i.Subs.Select(s => s.Lang).ToList(),
                i.State, i.Segments, remote.TryGetValue(i.Iid, out var r) ? r.BufferedTo : i.BufferedTo, r?.Complete ?? false, r?.Bytes ?? 0, i.Error)).ToList());
    });

    /// <summary>Appends items to the queue: movies, episodes (optionally plus the next N) and seasons.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="body">Request.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>New iids in order.</returns>
    [HttpPost("{pid}/Queue")]
    public Task<ActionResult<QueueResponse>> Queue([FromRoute] string pid, [FromBody] QueueRequest body, CancellationToken ct) => Guard<QueueResponse>(async () =>
    {
        CheckPid(pid);
        if (body.Items is not { Count: > 0 })
        {
            throw new QueueException(400, "items must not be empty");
        }

        if (body.Items.Any(i => i.ThenNext is < 0 or > PartyManager.QueueLimit))
        {
            throw new QueueException(400, "then_next must be between 0 and 50");
        }

        var options = new QueueOptions(body.AudioLang, body.SubLangs ?? new List<string>(), body.Mode ?? "auto", body.BurnSubIndex);
        var iids = await _manager.Append(pid, body.Items.Select(i => new QueueEntry(i.ItemId, i.ThenNext ?? 0)).ToList(), options, ct).ConfigureAwait(false);
        return new QueueResponse(iids);
    });

    /// <summary>Reorders the queue.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="body">New order.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>No content.</returns>
    [HttpPut("{pid}/Queue")]
    public Task<ActionResult<object>> Reorder([FromRoute] string pid, [FromBody] ReorderRequest body, CancellationToken ct) => Guard<object>(async () =>
    {
        CheckPid(pid);
        await _manager.Reorder(pid, body.Iids ?? new List<string>(), ct).ConfigureAwait(false);
        return null;
    });

    /// <summary>Removes an item and cancels its job.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>No content.</returns>
    [HttpDelete("{pid}/Queue/{iid}")]
    public Task<ActionResult<object>> Remove([FromRoute] string pid, [FromRoute] string iid, CancellationToken ct) => Guard<object>(async () =>
    {
        CheckPid(pid);
        await _manager.Remove(pid, iid, ct).ConfigureAwait(false);
        return null;
    });

    /// <summary>Ends the party on the relay, cancels jobs, deletes K.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>No content.</returns>
    [HttpPost("{pid}/End")]
    public Task<ActionResult<object>> End([FromRoute] string pid, CancellationToken ct) => Guard<object>(async () =>
    {
        CheckPid(pid);
        await _manager.End(pid, ct).ConfigureAwait(false);
        return null;
    });

    private static void CheckPid(string pid)
    {
        if (!Ids.IsPid(pid))
        {
            throw new QueueException(404, "no such party");
        }
    }

    private async Task<ActionResult<T>> Guard<T>(Func<Task<T?>> action)
    {
        try
        {
            var result = await action().ConfigureAwait(false);
            return result is null ? NoContent() : Ok(result);
        }
        catch (QueueException e)
        {
            return Problem(e.Message, statusCode: e.Status);
        }
        catch (RelayException e)
        {
            return Problem(e.Message, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (System.Net.Http.HttpRequestException e)
        {
            return Problem($"relay unreachable: {e.Message}", statusCode: StatusCodes.Status502BadGateway);
        }
        catch (InvalidOperationException e) when (!_relay.Configured)
        {
            return Problem(e.Message, statusCode: StatusCodes.Status503ServiceUnavailable);
        }
    }
}

/// <summary>POST /WatchParty body.</summary>
/// <param name="EndsAt">End time, unix ms.</param>
/// <param name="Autoadvance">Auto-advance (default on).</param>
public sealed record CreateRequest([property: JsonPropertyName("ends_at")] long EndsAt, [property: JsonPropertyName("autoadvance")] bool? Autoadvance);

/// <summary>POST /WatchParty response.</summary>
/// <param name="Pid">Party id.</param>
/// <param name="JoinUrl">Join link with the key in its fragment.</param>
public sealed record CreateResponse([property: JsonPropertyName("pid")] string Pid, [property: JsonPropertyName("join_url")] string JoinUrl);

/// <summary>GET /WatchParty entry.</summary>
/// <param name="Pid">Party id.</param>
/// <param name="EndsAt">End time, unix ms.</param>
/// <param name="Items">Queue length.</param>
/// <param name="JoinUrl">Join link.</param>
public sealed record PartySummary(
    [property: JsonPropertyName("pid")] string Pid,
    [property: JsonPropertyName("ends_at")] long EndsAt,
    [property: JsonPropertyName("items")] int Items,
    [property: JsonPropertyName("join_url")] string? JoinUrl);

/// <summary>Relay storage use.</summary>
/// <param name="BytesUsed">Bytes stored.</param>
/// <param name="MaxBytes">Cap.</param>
/// <param name="CurrentIid">Item viewers are on.</param>
public sealed record RelayUsage(
    [property: JsonPropertyName("bytes_used")] long BytesUsed,
    [property: JsonPropertyName("max_bytes")] long MaxBytes,
    [property: JsonPropertyName("current_iid")] string? CurrentIid);

/// <summary>GET /WatchParty/{pid} response.</summary>
/// <param name="Pid">Party id.</param>
/// <param name="EndsAt">End time, unix ms.</param>
/// <param name="Autoadvance">Auto-advance.</param>
/// <param name="JoinUrl">Join link.</param>
/// <param name="Relay">Relay usage, if reachable.</param>
/// <param name="RelayError">Why the relay could not be read.</param>
/// <param name="Items">Queue.</param>
public sealed record PartyDetails(
    [property: JsonPropertyName("pid")] string Pid,
    [property: JsonPropertyName("ends_at")] long EndsAt,
    [property: JsonPropertyName("autoadvance")] bool Autoadvance,
    [property: JsonPropertyName("join_url")] string? JoinUrl,
    [property: JsonPropertyName("relay")] RelayUsage? Relay,
    [property: JsonPropertyName("relay_error")] string? RelayError,
    [property: JsonPropertyName("items")] List<ItemDetails> Items);

/// <summary>One queue entry with its job state.</summary>
/// <param name="Iid">Relay item id.</param>
/// <param name="ItemId">Jellyfin item id.</param>
/// <param name="Title">Title.</param>
/// <param name="Group">Group.</param>
/// <param name="Label">Label.</param>
/// <param name="DurationS">Duration.</param>
/// <param name="Mode">Encoding mode.</param>
/// <param name="AudioLang">Chosen audio language.</param>
/// <param name="Subs">Subtitle languages.</param>
/// <param name="State">Job state.</param>
/// <param name="Segments">Segments uploaded by the current or last job.</param>
/// <param name="BufferedTo">Seconds on the relay.</param>
/// <param name="Complete">Fully on the relay.</param>
/// <param name="Bytes">Bytes on the relay.</param>
/// <param name="Error">Last error.</param>
public sealed record ItemDetails(
    [property: JsonPropertyName("iid")] string Iid,
    [property: JsonPropertyName("item_id")] Guid ItemId,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("group")] string Group,
    [property: JsonPropertyName("label")] string Label,
    [property: JsonPropertyName("duration_s")] double DurationS,
    [property: JsonPropertyName("mode")] string Mode,
    [property: JsonPropertyName("audio_lang")] string? AudioLang,
    [property: JsonPropertyName("subs")] List<string> Subs,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("segments")] int Segments,
    [property: JsonPropertyName("buffered_to")] double BufferedTo,
    [property: JsonPropertyName("complete")] bool Complete,
    [property: JsonPropertyName("bytes")] long Bytes,
    [property: JsonPropertyName("error")] string? Error);

/// <summary>POST /WatchParty/{pid}/Queue body.</summary>
public sealed class QueueRequest
{
    /// <summary>Gets or sets the items to add, in order.</summary>
    [JsonPropertyName("items")]
    public List<QueueRequestItem>? Items { get; set; }

    /// <summary>Gets or sets the preferred audio language.</summary>
    [JsonPropertyName("audio_lang")]
    public string? AudioLang { get; set; }

    /// <summary>Gets or sets the subtitle languages to upload.</summary>
    [JsonPropertyName("sub_langs")]
    public List<string>? SubLangs { get; set; }

    /// <summary>Gets or sets the encoding mode.</summary>
    [JsonPropertyName("mode")]
    public string? Mode { get; set; }

    /// <summary>Gets or sets the subtitle stream to burn in (forces transcode).</summary>
    [JsonPropertyName("burn_sub_index")]
    public int? BurnSubIndex { get; set; }
}

/// <summary>One requested item.</summary>
public sealed class QueueRequestItem
{
    /// <summary>Gets or sets the movie, episode or season id.</summary>
    [JsonPropertyName("item_id")]
    public Guid ItemId { get; set; }

    /// <summary>Gets or sets how many following episodes to add.</summary>
    [JsonPropertyName("then_next")]
    public int? ThenNext { get; set; }
}

/// <summary>POST /WatchParty/{pid}/Queue response.</summary>
/// <param name="Iids">New iids in order.</param>
public sealed record QueueResponse([property: JsonPropertyName("iids")] List<string> Iids);

/// <summary>PUT /WatchParty/{pid}/Queue body.</summary>
public sealed class ReorderRequest
{
    /// <summary>Gets or sets every queued iid, in the new order.</summary>
    [JsonPropertyName("iids")]
    public List<string>? Iids { get; set; }
}
