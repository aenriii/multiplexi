using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Plugin.WatchParty.Queueing;

/// <summary>An episode reduced to what queue expansion needs.</summary>
/// <param name="Id">Jellyfin item id.</param>
/// <param name="Season">Season number (0 = specials).</param>
/// <param name="Episode">Episode number within the season.</param>
/// <param name="Unavailable">Missing or virtual (no file on disk).</param>
public sealed record EpisodeRef(Guid Id, int? Season, int? Episode, bool Unavailable);

/// <summary>"This episode + next N" and whole-season expansion. A snapshot at add time.</summary>
public static class Expansion
{
    /// <summary>Playable episodes in aired order: no specials, nothing missing or virtual.</summary>
    /// <param name="episodes">Episodes of a series or season.</param>
    /// <returns>Ordered playable episodes.</returns>
    public static List<EpisodeRef> Playable(IEnumerable<EpisodeRef> episodes) =>
        episodes
            .Where(e => !e.Unavailable && e.Season is > 0)
            .OrderBy(e => e.Season)
            .ThenBy(e => e.Episode ?? int.MaxValue)
            .ToList();

    /// <summary>The start episode plus the following <paramref name="n"/> of the same series, crossing seasons.</summary>
    /// <param name="seriesEpisodes">All episodes of the series.</param>
    /// <param name="start">The chosen episode.</param>
    /// <param name="n">How many to add after it.</param>
    /// <returns>Item ids in play order; just the start if it isn't a regular episode.</returns>
    public static List<Guid> ThenNext(IEnumerable<EpisodeRef> seriesEpisodes, Guid start, int n)
    {
        var ordered = Playable(seriesEpisodes);
        var idx = ordered.FindIndex(e => e.Id == start);
        if (idx < 0)
        {
            return new List<Guid> { start };
        }

        return ordered.Skip(idx).Take(n + 1).Select(e => e.Id).ToList();
    }

    /// <summary>A season's playable episodes in order.</summary>
    /// <param name="seasonEpisodes">Episodes Jellyfin lists under the season.</param>
    /// <param name="seasonNumber">The season's number; specials listed inside a regular season are skipped.</param>
    /// <returns>Item ids in play order.</returns>
    public static List<Guid> Season(IEnumerable<EpisodeRef> seasonEpisodes, int? seasonNumber) =>
        seasonEpisodes
            .Where(e => !e.Unavailable && (seasonNumber == 0 || e.Season != 0))
            .OrderBy(e => e.Episode ?? int.MaxValue)
            .Select(e => e.Id)
            .ToList();
}
