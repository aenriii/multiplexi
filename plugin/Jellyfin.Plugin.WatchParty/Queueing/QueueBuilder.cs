using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.WatchParty.Parties;
using MediaBrowser.Controller.Dto;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.WatchParty.Queueing;

/// <summary>A queue request that cannot be honoured.</summary>
public sealed class QueueException : Exception
{
    /// <summary>Initializes a new instance of the <see cref="QueueException"/> class.</summary>
    /// <param name="status">HTTP status to answer with.</param>
    /// <param name="message">Reason.</param>
    public QueueException(int status, string message)
        : base(message)
    {
        Status = status;
    }

    /// <summary>Gets the HTTP status.</summary>
    public int Status { get; }
}

/// <summary>Track and mode options for a batch of queued items.</summary>
/// <param name="AudioLang">Preferred audio language.</param>
/// <param name="SubLangs">Subtitle languages to upload.</param>
/// <param name="Mode">auto, copy, audio or transcode.</param>
/// <param name="BurnSubIndex">Subtitle stream to burn in, as an index among subtitle streams.</param>
public sealed record QueueOptions(string? AudioLang, IReadOnlyList<string> SubLangs, string Mode, int? BurnSubIndex);

/// <summary>Turns library items into queue entries: expansion, track choice, mode, metadata.</summary>
public sealed class QueueBuilder
{
    private readonly ILibraryManager _library;

    /// <summary>Initializes a new instance of the <see cref="QueueBuilder"/> class.</summary>
    /// <param name="library">Library manager.</param>
    public QueueBuilder(ILibraryManager library)
    {
        _library = library;
    }

    /// <summary>Expands one request entry into playable items, in order.</summary>
    /// <param name="itemId">Movie, episode or season id.</param>
    /// <param name="thenNext">For an episode, how many following episodes to add.</param>
    /// <returns>Items in play order.</returns>
    public List<BaseItem> Expand(Guid itemId, int thenNext)
    {
        var item = _library.GetItemById(itemId) ?? throw new QueueException(404, $"no library item {itemId}");
        switch (item)
        {
            case Episode e when thenNext > 0:
            {
                var all = Episodes(e.SeriesId);
                return Expansion.ThenNext(all.Select(Ref), e.Id, thenNext).Select(id => all.First(x => x.Id == id)).Cast<BaseItem>().ToList();
            }

            case Season s:
            {
                var eps = Episodes(s.Id);
                var ids = Expansion.Season(eps.Select(Ref), s.IndexNumber);
                if (ids.Count == 0)
                {
                    throw new QueueException(400, $"season {s.Name} has no playable episodes");
                }

                return ids.Select(id => eps.First(x => x.Id == id)).Cast<BaseItem>().ToList();
            }

            case Video v:
                return new List<BaseItem> { v };
            default:
                throw new QueueException(400, $"{item.Name} is not a movie, episode or season");
        }
    }

    /// <summary>Builds the queue entry for one item.</summary>
    /// <param name="item">Library item.</param>
    /// <param name="options">Track and mode options.</param>
    /// <param name="budgetMbps">Upload budget.</param>
    /// <returns>A queued item with a fresh iid.</returns>
    public static PartyItem Build(BaseItem item, QueueOptions options, double budgetMbps)
    {
        if (string.IsNullOrEmpty(item.Path) || !File.Exists(item.Path))
        {
            throw new QueueException(400, $"{item.Name} has no media file on this server");
        }

        var duration = (item.RunTimeTicks ?? 0) / (double)TimeSpan.TicksPerSecond;
        if (duration <= 0)
        {
            throw new QueueException(400, $"{item.Name} has an unknown duration; refresh its metadata");
        }

        var streams = item.GetMediaStreams();
        var audio = Tracks.Embedded(streams, MediaStreamType.Audio);
        var audioIndex = Tracks.PickAudio(audio, options.AudioLang);
        var video = Tracks.Embedded(streams, MediaStreamType.Video).FirstOrDefault();
        var subtitles = Tracks.Embedded(streams, MediaStreamType.Subtitle);

        var burnText = false;
        if (options.BurnSubIndex is { } burn)
        {
            if (burn < 0 || burn >= subtitles.Count)
            {
                throw new QueueException(400, $"{item.Name} has no subtitle stream {burn} (it has {subtitles.Count})");
            }

            burnText = subtitles[burn].IsTextSubtitleStream;
        }

        var containerBitrate = item.GetMediaSources(false).FirstOrDefault()?.Bitrate;
        var mode = Tracks.DecideMode(video, audioIndex is { } ai ? audio[ai] : null, containerBitrate, budgetMbps, options.Mode, options.BurnSubIndex is not null);
        if (options.BurnSubIndex is not null && mode != "transcode")
        {
            throw new QueueException(400, "burning in subtitles needs transcode mode");
        }

        var subs = new List<SubtitleSource>();
        foreach (var lang in options.SubLangs.Select(l => l.ToLowerInvariant()).Distinct())
        {
            if (Tracks.PickSubtitle(streams, lang) is { } pick)
            {
                subs.Add(new SubtitleSource { Lang = lang, StreamIndex = pick.EmbeddedIndex, ExternalPath = pick.EmbeddedIndex is null ? pick.Stream.Path : null });
            }
        }

        var meta = item switch
        {
            Episode e => Labels.Episode(e.SeriesName, e.ParentIndexNumber ?? e.Season?.IndexNumber, e.IndexNumber, e.Name),
            Movie m => Labels.Movie(m.Name, m.ProductionYear),
            _ => Labels.Other(item.Name),
        };
        meta.Subs = subs.Count > 0 ? subs.Select(s => s.Lang).ToList() : null;

        return new PartyItem
        {
            Iid = Ids.NewIid(),
            ItemId = item.Id,
            Path = item.Path,
            DurationS = Math.Round(duration, 3),
            AudioIndex = audioIndex,
            AudioLang = audioIndex is { } i ? audio[i].Language : null,
            Mode = mode,
            ModeAuto = options.Mode == "auto",
            Subs = subs,
            BurnSubIndex = options.BurnSubIndex,
            BurnSubText = burnText,
            Meta = meta,
        };
    }

    private List<Episode> Episodes(Guid ancestor) =>
        _library.GetItemList(new InternalItemsQuery
        {
            AncestorIds = new[] { ancestor },
            IncludeItemTypes = new[] { BaseItemKind.Episode },
            Recursive = true,
            DtoOptions = new DtoOptions(false),
        }).OfType<Episode>().ToList();

    private static EpisodeRef Ref(Episode e) =>
        new(e.Id, e.ParentIndexNumber ?? e.Season?.IndexNumber, e.IndexNumber, e.IsMissingEpisode || e.IsVirtualItem || string.IsNullOrEmpty(e.Path));
}
