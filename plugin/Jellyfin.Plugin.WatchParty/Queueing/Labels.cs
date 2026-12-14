using System.Globalization;
using Jellyfin.Plugin.WatchParty.Parties;

namespace Jellyfin.Plugin.WatchParty.Queueing;

/// <summary>Queue metadata text: group like "Show, S2", label like "S02E03 · Episode title".</summary>
public static class Labels
{
    /// <summary>Metadata for an episode.</summary>
    /// <param name="series">Series name.</param>
    /// <param name="season">Season number.</param>
    /// <param name="episode">Episode number.</param>
    /// <param name="name">Episode title.</param>
    /// <returns>Metadata.</returns>
    public static ItemMeta Episode(string? series, int? season, int? episode, string? name)
    {
        var title = name ?? string.Empty;
        var code = season is { } s && episode is { } e ? string.Create(CultureInfo.InvariantCulture, $"S{s:00}E{e:00}") : null;
        return new ItemMeta
        {
            Title = title,
            Group = season is { } sn ? string.Create(CultureInfo.InvariantCulture, $"{series}, S{sn}") : series ?? string.Empty,
            Label = code is null ? title : string.IsNullOrWhiteSpace(title) ? code : $"{code} · {title}",
        };
    }

    /// <summary>Metadata for a movie.</summary>
    /// <param name="name">Movie title.</param>
    /// <param name="year">Production year.</param>
    /// <returns>Metadata.</returns>
    public static ItemMeta Movie(string? name, int? year)
    {
        name ??= string.Empty;
        var withYear = year is { } y ? string.Create(CultureInfo.InvariantCulture, $" ({y})") : null;
        // Without online metadata Jellyfin keeps "(2001)" from the folder name in the title.
        var label = withYear is null || name.EndsWith(withYear, System.StringComparison.Ordinal) ? name : name + withYear;
        return new ItemMeta { Title = name, Group = "Movies", Label = label };
    }

    /// <summary>Metadata for any other video.</summary>
    /// <param name="name">Title.</param>
    /// <returns>Metadata.</returns>
    public static ItemMeta Other(string? name) => new() { Title = name ?? string.Empty, Group = string.Empty, Label = name ?? string.Empty };
}
