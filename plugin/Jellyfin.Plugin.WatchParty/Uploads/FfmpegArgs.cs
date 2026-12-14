using System.Collections.Generic;
using System.Globalization;
using Jellyfin.Plugin.WatchParty.Parties;

namespace Jellyfin.Plugin.WatchParty.Uploads;

/// <summary>ffmpeg arguments for one item, matching the spec and tools/multiplexi.py.</summary>
public static class FfmpegArgs
{
    /// <summary>Arguments per encoding mode.</summary>
    public static readonly IReadOnlyDictionary<string, string[]> ModeArgs = new Dictionary<string, string[]>
    {
        ["copy"] = new[] { "-c", "copy" },
        ["audio"] = new[] { "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ac", "2" },
        ["transcode"] = new[]
        {
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-maxrate", "10M", "-bufsize", "20M",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ac", "2",
        },
    };

    /// <summary>Builds the HLS upload command line (without the ffmpeg path).</summary>
    /// <param name="item">Item to encode.</param>
    /// <param name="uploadBase">Upload proxy base URL for this job.</param>
    /// <param name="keyinfoPath">Keyinfo file path.</param>
    /// <param name="readrate">Readrate for prefire jobs; null for the current item.</param>
    /// <returns>Arguments.</returns>
    public static List<string> Build(PartyItem item, string uploadBase, string keyinfoPath, double? readrate)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-loglevel", "error" };
        if (readrate is { } r)
        {
            args.AddRange(new[] { "-readrate", r.ToString(CultureInfo.InvariantCulture) });
        }

        args.AddRange(new[] { "-i", item.Path });
        if (item.BurnSubIndex is { } burn)
        {
            var filter = item.BurnSubText
                ? $"[0:v:0]subtitles='{EscapeFilterPath(item.Path)}':si={burn}[v]"
                : $"[0:v:0][0:s:{burn}]overlay[v]";
            args.AddRange(new[] { "-filter_complex", filter, "-map", "[v]" });
        }
        else
        {
            args.AddRange(new[] { "-map", "0:v:0" });
        }

        if (item.AudioIndex is { } a)
        {
            args.AddRange(new[] { "-map", $"0:a:{a}" });
        }

        args.AddRange(ModeArgs[item.Mode]);
        args.AddRange(new[]
        {
            "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "event", "-hls_flags", "periodic_rekey",
            "-hls_segment_type", "mpegts",
            "-hls_segment_filename", $"{uploadBase}/seg_%06d.ts",
            "-hls_key_info_file", keyinfoPath,
            "-method", "PUT",
            $"{uploadBase}/index.m3u8",
        });
        return args;
    }

    /// <summary>Arguments that extract one text subtitle track to WebVTT on stdout.</summary>
    /// <param name="item">Item.</param>
    /// <param name="sub">Subtitle track.</param>
    /// <returns>Arguments.</returns>
    public static List<string> Subtitle(PartyItem item, SubtitleSource sub)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-loglevel", "error" };
        if (sub.ExternalPath is { } ext)
        {
            args.AddRange(new[] { "-i", ext, "-map", "0:s:0" });
        }
        else
        {
            args.AddRange(new[] { "-i", item.Path, "-map", $"0:s:{sub.StreamIndex}" });
        }

        args.AddRange(new[] { "-f", "webvtt", "-" });
        return args;
    }

    private static string EscapeFilterPath(string path) =>
        path.Replace("\\", "\\\\", System.StringComparison.Ordinal)
            .Replace("'", "\\'", System.StringComparison.Ordinal)
            .Replace(":", "\\:", System.StringComparison.Ordinal);
}
