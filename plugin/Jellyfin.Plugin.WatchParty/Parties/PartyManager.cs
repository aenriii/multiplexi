using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WatchParty.Crypto;
using Jellyfin.Plugin.WatchParty.Uploads;
using Jellyfin.Plugin.WatchParty.Queueing;
using Jellyfin.Plugin.WatchParty.Relay;

namespace Jellyfin.Plugin.WatchParty.Parties;

/// <summary>One entry of a queue request.</summary>
/// <param name="ItemId">Movie, episode or season id.</param>
/// <param name="ThenNext">For an episode: add this many following episodes too.</param>
public sealed record QueueEntry(Guid ItemId, int ThenNext);

/// <summary>Party lifecycle: create, queue, remove, reorder, end.</summary>
public sealed class PartyManager
{
    /// <summary>Most items a party's queue may hold.</summary>
    public const int QueueLimit = 50;

    private const long MaxPartyMs = 48L * 3600 * 1000;

    private readonly PartyStore _store;
    private readonly RelayClient _relay;
    private readonly QueueBuilder _builder;
    private readonly JobWorker _worker;
    private readonly Func<double> _budgetMbps;
    private readonly SemaphoreSlim _queueLock = new(1, 1);

    /// <summary>Initializes a new instance of the <see cref="PartyManager"/> class.</summary>
    /// <param name="store">Party store.</param>
    /// <param name="relay">Relay client.</param>
    /// <param name="builder">Queue builder.</param>
    /// <param name="worker">Upload worker.</param>
    /// <param name="budgetMbps">Current upload budget setting.</param>
    public PartyManager(PartyStore store, RelayClient relay, QueueBuilder builder, JobWorker worker, Func<double> budgetMbps)
    {
        _store = store;
        _relay = relay;
        _builder = builder;
        _worker = worker;
        _budgetMbps = budgetMbps;
    }

    /// <summary>Gets the store.</summary>
    public PartyStore Store => _store;

    /// <summary>Creates a party: new pid and K, registered on the relay.</summary>
    /// <param name="endsAt">End time, unix ms.</param>
    /// <param name="autoadvance">Auto-advance.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>The pid and join link.</returns>
    public async Task<(string Pid, string JoinUrl)> Create(long endsAt, bool autoadvance, CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (endsAt <= now || endsAt > now + MaxPartyMs)
        {
            throw new QueueException(400, "ends_at must be in the future and at most 48 hours away");
        }

        var pid = Ids.NewPid();
        var k = RandomNumberGenerator.GetBytes(32);
        await _relay.PutParty(pid, endsAt, autoadvance, ct).ConfigureAwait(false);
        _store.Add(new PartyState { Pid = pid, EndsAt = endsAt, Autoadvance = autoadvance, CreatedAt = now }, k);
        return (pid, JoinUrl(pid, k));
    }

    /// <summary>The join link, which carries K in its fragment.</summary>
    /// <param name="pid">Party id.</param>
    /// <returns>The link, or null if the key is gone.</returns>
    public string? JoinUrl(string pid) => _store.GetKey(pid) is { } k ? JoinUrl(pid, k) : null;

    /// <summary>Appends items (expanded) to the queue and pushes it to the relay.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="entries">Requested items.</param>
    /// <param name="options">Track and mode options.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>New iids in order.</returns>
    public async Task<List<string>> Append(string pid, IReadOnlyList<QueueEntry> entries, QueueOptions options, CancellationToken ct)
    {
        if (!Tracks.Modes.Contains(options.Mode))
        {
            throw new QueueException(400, "mode must be auto, copy, audio or transcode");
        }

        if (options.SubLangs.Any(l => l.Length is < 2 or > 3 || !l.All(char.IsAsciiLetterLower)))
        {
            throw new QueueException(400, "sub_langs must be 2-3 letter lowercase codes like eng");
        }

        // Expand and probe everything before touching the queue, so a bad entry adds nothing.
        var budget = _budgetMbps();
        var built = entries.SelectMany(e => _builder.Expand(e.ItemId, e.ThenNext)).Select(i => QueueBuilder.Build(i, options, budget)).ToList();

        await _queueLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var ok = _store.Update(pid, p =>
            {
                if (p.Items.Count + built.Count > QueueLimit)
                {
                    throw new QueueException(400, $"the queue holds at most {QueueLimit} items");
                }

                p.Items.AddRange(built);
                return true;
            });
            if (!ok)
            {
                throw new QueueException(404, "no such party");
            }

            try
            {
                await PushQueue(pid, ct).ConfigureAwait(false);
            }
            catch
            {
                // Keep local state matching the relay's queue.
                var added = built.Select(b => b.Iid).ToHashSet();
                _store.Update(pid, p => p.Items.RemoveAll(i => added.Contains(i.Iid)));
                throw;
            }
        }
        finally
        {
            _queueLock.Release();
        }

        return built.Select(b => b.Iid).ToList();
    }

    /// <summary>Removes an item and cancels its job.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task Remove(string pid, string iid, CancellationToken ct)
    {
        await _queueLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var removed = _store.Update(pid, p => p.Items.RemoveAll(i => i.Iid == iid) > 0);
            if (!removed)
            {
                throw new QueueException(404, "no such party or item");
            }

            _worker.Cancel(pid, iid);
            await PushQueue(pid, ct).ConfigureAwait(false);
        }
        finally
        {
            _queueLock.Release();
        }
    }

    /// <summary>Reorders the queue; <paramref name="iids"/> must be a permutation of it.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iids">New order.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task Reorder(string pid, IReadOnlyList<string> iids, CancellationToken ct)
    {
        await _queueLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var ok = _store.Update(pid, p =>
            {
                if (iids.Count != p.Items.Count || !iids.ToHashSet().SetEquals(p.Items.Select(i => i.Iid)))
                {
                    throw new QueueException(400, "iids must list every queued item exactly once");
                }

                var byIid = p.Items.ToDictionary(i => i.Iid);
                p.Items = iids.Select(i => byIid[i]).ToList();
                return true;
            });
            if (!ok)
            {
                throw new QueueException(404, "no such party");
            }

            await PushQueue(pid, ct).ConfigureAwait(false);
        }
        finally
        {
            _queueLock.Release();
        }
    }

    /// <summary>Ends the party on the relay, cancels its jobs and deletes K.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task End(string pid, CancellationToken ct)
    {
        if (_store.Get(pid) is null)
        {
            throw new QueueException(404, "no such party");
        }

        _worker.Cancel(pid, null);
        await _relay.End(pid, ct).ConfigureAwait(false);
        _store.Delete(pid);
    }

    /// <summary>Sends the whole queue, metadata encrypted, to the relay.</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="ct">Cancellation.</param>
    /// <returns>A task.</returns>
    public async Task PushQueue(string pid, CancellationToken ct)
    {
        var party = _store.Get(pid) ?? throw new QueueException(404, "no such party");
        var k = _store.GetKey(pid) ?? throw new QueueException(404, "party key is gone");
        var metaKey = PartyCrypto.DeriveMetaKey(k, pid);
        var queue = party.Items
            .Select(i => new RelayQueueItem(i.Iid, PartyCrypto.SealBlob(metaKey, JsonSerializer.SerializeToUtf8Bytes(i.Meta)), i.DurationS))
            .ToList();
        await _relay.PutQueue(pid, queue, ct).ConfigureAwait(false);
    }

    private string JoinUrl(string pid, byte[] k) => $"{_relay.BaseUrl}/p/{pid}#k={PartyCrypto.Base64UrlEncode(k)}";
}
