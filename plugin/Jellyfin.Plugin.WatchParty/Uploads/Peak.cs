using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Jellyfin.Plugin.WatchParty.Uploads;

/// <summary>
/// Peak video bitrate. Averages hide bursts: an episode averaging 6.7 Mb/s can
/// spike to 44 Mb/s, which no upload keeps up with and which makes 50 MB segments
/// the relay refuses. Copy and audio modes are only safe when the peaks fit the budget.
/// </summary>
public static class Peak
{
    /// <summary>Window the peak is measured over, seconds.</summary>
    public const int WindowS = 10;

    /// <summary>Files larger than this are sampled instead of read in full.</summary>
    public const long SampleAboveBytes = 6_000_000_000;

    /// <summary>Highest bitrate over aligned windows, from ffprobe <c>packet=pts_time,size</c> CSV.</summary>
    /// <param name="csv">ffprobe output.</param>
    /// <returns>Mb/s.</returns>
    public static double Mbps(string csv)
    {
        var windows = new Dictionary<long, long>();
        foreach (var line in csv.Split('\n'))
        {
            var parts = line.Trim().TrimEnd(',').Split(',');
            if (parts.Length != 2
                || !double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var t)
                || !long.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var size))
            {
                continue;
            }

            var w = (long)Math.Floor(t / WindowS);
            windows[w] = windows.GetValueOrDefault(w) + size;
        }

        return windows.Count == 0 ? 0 : windows.Values.Max() * 8.0 / WindowS / 1e6;
    }

    /// <summary>ffprobe arguments that list video packet times and sizes, sampling big files.</summary>
    /// <param name="path">Media file.</param>
    /// <param name="fileBytes">File size.</param>
    /// <param name="durationS">Duration.</param>
    /// <returns>Arguments.</returns>
    public static List<string> ProbeArgs(string path, long fileBytes, double durationS)
    {
        var args = new List<string> { "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size", "-of", "csv=p=0" };
        if (fileBytes > SampleAboveBytes && durationS > 600)
        {
            args.Add("-read_intervals");
            args.Add(string.Join(',', Enumerable.Range(0, 40).Select(i => string.Create(CultureInfo.InvariantCulture, $"{durationS * i / 40:0}%+15"))));
        }

        args.Add(path);
        return args;
    }
}
