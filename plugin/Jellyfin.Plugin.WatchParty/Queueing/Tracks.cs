using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.WatchParty.Queueing;

/// <summary>Track choice by language (never by index) and the encoding mode decision.</summary>
public static class Tracks
{
    /// <summary>Encoding modes.</summary>
    public static readonly string[] Modes = { "auto", "copy", "audio", "transcode" };

    /// <summary>Streams of one type that are inside the container, in ffmpeg's order.</summary>
    /// <param name="streams">All media streams.</param>
    /// <param name="type">Stream type.</param>
    /// <returns>Embedded streams of that type ordered by index.</returns>
    public static List<MediaStream> Embedded(IEnumerable<MediaStream> streams, MediaStreamType type) =>
        streams.Where(s => s.Type == type && !s.IsExternal).OrderBy(s => s.Index).ToList();

    /// <summary>Index (within <paramref name="audio"/>) of the first stream in the language, else the default, else the first.</summary>
    /// <param name="audio">Embedded audio streams in order.</param>
    /// <param name="lang">Preferred language.</param>
    /// <returns>The index, or null if there is no audio.</returns>
    public static int? PickAudio(IReadOnlyList<MediaStream> audio, string? lang)
    {
        if (audio.Count == 0)
        {
            return null;
        }

        if (!string.IsNullOrWhiteSpace(lang))
        {
            for (var i = 0; i < audio.Count; i++)
            {
                if (string.Equals(audio[i].Language, lang, StringComparison.OrdinalIgnoreCase))
                {
                    return i;
                }
            }
        }

        for (var i = 0; i < audio.Count; i++)
        {
            if (audio[i].IsDefault)
            {
                return i;
            }
        }

        return 0;
    }

    /// <summary>First text subtitle in the language, embedded or external; no default fallback.</summary>
    /// <param name="streams">All media streams.</param>
    /// <param name="lang">Language.</param>
    /// <returns>The stream and, if embedded, its index among embedded subtitle streams.</returns>
    public static (MediaStream Stream, int? EmbeddedIndex)? PickSubtitle(IReadOnlyList<MediaStream> streams, string lang)
    {
        var embedded = Embedded(streams, MediaStreamType.Subtitle);
        for (var i = 0; i < embedded.Count; i++)
        {
            if (embedded[i].IsTextSubtitleStream && string.Equals(embedded[i].Language, lang, StringComparison.OrdinalIgnoreCase))
            {
                return (embedded[i], i);
            }
        }

        var external = streams.FirstOrDefault(s => s.Type == MediaStreamType.Subtitle && s.IsExternal && s.IsTextSubtitleStream
            && !string.IsNullOrEmpty(s.Path) && string.Equals(s.Language, lang, StringComparison.OrdinalIgnoreCase));
        return external is null ? null : (external, null);
    }

    /// <summary>
    /// copy: browser-playable H.264 + AAC; audio: such H.264 with other audio;
    /// transcode: anything else, a burned-in subtitle, or video above 80% of the upload budget.
    /// </summary>
    /// <param name="video">First video stream.</param>
    /// <param name="audio">Chosen audio stream.</param>
    /// <param name="containerBitrate">Overall bitrate if the video stream has none.</param>
    /// <param name="budgetMbps">Upload budget.</param>
    /// <param name="forced">auto, or a mode to use as is.</param>
    /// <param name="burn">Whether a subtitle is burned in.</param>
    /// <returns>copy, audio or transcode.</returns>
    public static string DecideMode(MediaStream? video, MediaStream? audio, long? containerBitrate, double budgetMbps, string forced = "auto", bool burn = false)
    {
        if (forced != "auto")
        {
            return forced;
        }

        if (burn || video is null)
        {
            return "transcode";
        }

        // Browsers only decode 8-bit 4:2:0 H.264.
        var browserH264 = string.Equals(video.Codec, "h264", StringComparison.OrdinalIgnoreCase)
            && video.PixelFormat is "yuv420p" or "yuvj420p" or null
            && (video.BitDepth ?? 8) == 8;
        var bitrate = video.BitRate ?? containerBitrate ?? 0;
        if (!browserH264 || bitrate > 0.8 * budgetMbps * 1_000_000)
        {
            return "transcode";
        }

        return audio is null || string.Equals(audio.Codec, "aac", StringComparison.OrdinalIgnoreCase) ? "copy" : "audio";
    }
}
