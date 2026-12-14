using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Relay;

namespace Jellyfin.Plugin.WatchParty.Uploads;

/// <summary>Which item uploads next: only the current item plus PrefireAhead, current first.</summary>
public static class Scheduler
{
    /// <summary>The current item plus the next <paramref name="ahead"/>.</summary>
    /// <param name="iids">Queue in play order.</param>
    /// <param name="current">The relay's current item.</param>
    /// <param name="ahead">PrefireAhead.</param>
    /// <returns>The upload window.</returns>
    public static List<string> Window(IReadOnlyList<string> iids, string? current, int ahead)
    {
        var start = current is null ? 0 : iids.ToList().IndexOf(current);
        return iids.Skip(start < 0 ? 0 : start).Take(1 + ahead).ToList();
    }

    /// <summary>Highest-priority item in the window that still needs uploading.</summary>
    /// <param name="items">Queue.</param>
    /// <param name="current">The relay's current item.</param>
    /// <param name="ahead">PrefireAhead.</param>
    /// <returns>The item, or null.</returns>
    public static PartyItem? Next(IReadOnlyList<PartyItem> items, string? current, int ahead)
    {
        var byIid = items.ToDictionary(i => i.Iid);
        return Window(items.Select(i => i.Iid).ToList(), current, ahead)
            .Select(iid => byIid[iid])
            .FirstOrDefault(i => i.State is JobState.Queued or JobState.Running);
    }

    /// <summary>
    /// Puts items back in line: blocked ones once the relay has freed space, and
    /// done ones inside the window that the relay has evicted (someone went back).
    /// </summary>
    /// <param name="party">Party, changed in place.</param>
    /// <param name="status">Relay status.</param>
    /// <param name="ahead">PrefireAhead.</param>
    /// <param name="blockedAt">bytes_used when each blocked item hit 507, by iid.</param>
    /// <returns>True if anything changed.</returns>
    public static bool Requeue(PartyState party, RelayStatus status, int ahead, IDictionary<string, long> blockedAt)
    {
        var remote = status.Items.ToDictionary(i => i.Iid);
        var window = Window(party.Items.Select(i => i.Iid).ToList(), status.CurrentIid, ahead).ToHashSet();
        var changed = false;
        foreach (var item in party.Items)
        {
            if (item.State == JobState.Blocked && blockedAt.TryGetValue(item.Iid, out var at) && status.BytesUsed < at)
            {
                item.State = JobState.Queued;
                changed = true;
            }
            else if (item.State == JobState.Done && window.Contains(item.Iid) && remote.TryGetValue(item.Iid, out var r) && r.Bytes == 0)
            {
                item.State = JobState.Queued;
                item.Attempts = 0;
                item.SubsUploaded = false;
                changed = true;
            }
        }

        return changed;
    }
}
