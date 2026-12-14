using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Queueing;
using Jellyfin.Plugin.WatchParty.Relay;
using Jellyfin.Plugin.WatchParty.Uploads;
using MediaBrowser.Model.Entities;
using Xunit;

namespace Jellyfin.Plugin.WatchParty.Tests;

public class ExpansionTests
{
    private static readonly Guid[] G = Enumerable.Range(0, 20).Select(i => new Guid(i, 0, 0, new byte[8])).ToArray();

    // S1E1..E3, S1E4 missing, special S0E1, S2E1 virtual, S2E2..E3, S3E1
    private static readonly List<EpisodeRef> Series = new()
    {
        new(G[5], 2, 2, false),
        new(G[0], 1, 1, false),
        new(G[2], 1, 3, false),
        new(G[1], 1, 2, false),
        new(G[3], 1, 4, true),
        new(G[9], 0, 1, false),
        new(G[4], 2, 1, true),
        new(G[6], 2, 3, false),
        new(G[7], 3, 1, false),
    };

    [Fact]
    public void ThenNextCrossesSeasonsAndSkipsMissingVirtualAndSpecials()
    {
        Assert.Equal(new[] { G[1], G[2], G[5], G[6] }, Expansion.ThenNext(Series, G[1], 3));
    }

    [Fact]
    public void ThenNextStopsAtTheEnd()
    {
        Assert.Equal(new[] { G[6], G[7] }, Expansion.ThenNext(Series, G[6], 5));
        Assert.Equal(new[] { G[0] }, Expansion.ThenNext(Series, G[0], 0));
    }

    [Fact]
    public void ThenNextFromASpecialAddsOnlyThatSpecial()
    {
        Assert.Equal(new[] { G[9] }, Expansion.ThenNext(Series, G[9], 3));
    }

    [Fact]
    public void SeasonInOrderSkippingMissingAndInlineSpecials()
    {
        var season1 = new List<EpisodeRef> { new(G[2], 1, 3, false), new(G[0], 1, 1, false), new(G[3], 1, 4, true), new(G[9], 0, 1, false), new(G[1], 1, 2, false) };
        Assert.Equal(new[] { G[0], G[1], G[2] }, Expansion.Season(season1, 1));
        Assert.Equal(new[] { G[9] }, Expansion.Season(new[] { new EpisodeRef(G[9], 0, 1, false) }, 0));
    }
}

public class TrackTests
{
    private static MediaStream A(int index, string codec, string? lang, bool isDefault = false) =>
        new() { Type = MediaStreamType.Audio, Index = index, Codec = codec, Language = lang, IsDefault = isDefault };

    private static MediaStream V(string codec = "h264", string pix = "yuv420p", int? bitrate = 5_000_000) =>
        new() { Type = MediaStreamType.Video, Index = 0, Codec = codec, PixelFormat = pix, BitRate = bitrate };

    [Fact]
    public void AudioByLanguageNotIndex()
    {
        var a = Tracks.Embedded(new[] { V(), A(1, "aac", "eng", true), A(2, "aac", "jpn") }, MediaStreamType.Audio);
        var b = Tracks.Embedded(new[] { V(), A(2, "aac", "eng", true), A(1, "aac", "jpn") }, MediaStreamType.Audio);
        Assert.Equal(1, Tracks.PickAudio(a, "jpn"));
        Assert.Equal(0, Tracks.PickAudio(b, "jpn"));
        Assert.Equal(0, Tracks.PickAudio(b, "JPN"));
    }

    [Fact]
    public void AudioFallsBackToDefaultThenFirst()
    {
        var s = Tracks.Embedded(new[] { A(1, "aac", "eng"), A(2, "aac", "fra", true) }, MediaStreamType.Audio);
        Assert.Equal(1, Tracks.PickAudio(s, "jpn"));
        Assert.Equal(1, Tracks.PickAudio(s, null));
        Assert.Equal(0, Tracks.PickAudio(Tracks.Embedded(new[] { A(1, "aac", null), A(2, "aac", null) }, MediaStreamType.Audio), "jpn"));
        Assert.Null(Tracks.PickAudio(new List<MediaStream>(), "jpn"));
    }

    [Fact]
    public void ExternalAudioIsNotCounted()
    {
        var s = Tracks.Embedded(new[] { new MediaStream { Type = MediaStreamType.Audio, Index = 5, Language = "jpn", IsExternal = true }, A(1, "aac", "eng") }, MediaStreamType.Audio);
        Assert.Single(s);
    }

    [Fact]
    public void SubtitlesTextOnlyEmbeddedThenExternal()
    {
        var streams = new List<MediaStream>
        {
            new() { Type = MediaStreamType.Subtitle, Index = 3, Codec = "PGSSUB", Language = "eng" },
            new() { Type = MediaStreamType.Subtitle, Index = 4, Codec = "subrip", Language = "eng" },
            new() { Type = MediaStreamType.Subtitle, Index = 9, Codec = "subrip", Language = "spa", IsExternal = true, Path = "/m/a.spa.srt" },
        };
        var eng = Tracks.PickSubtitle(streams, "eng");
        Assert.Equal(1, eng?.EmbeddedIndex);
        var spa = Tracks.PickSubtitle(streams, "spa");
        Assert.Null(spa?.EmbeddedIndex);
        Assert.Equal("/m/a.spa.srt", spa?.Stream.Path);
        Assert.Null(Tracks.PickSubtitle(streams.Take(1).ToList(), "eng"));
        Assert.Null(Tracks.PickSubtitle(streams, "jpn"));
    }

    [Fact]
    public void Modes()
    {
        Assert.Equal("copy", Tracks.DecideMode(V(), A(1, "aac", null), null, 35));
        Assert.Equal("copy", Tracks.DecideMode(V(), null, null, 35));
        Assert.Equal("audio", Tracks.DecideMode(V(), A(1, "ac3", null), null, 35));
        Assert.Equal("transcode", Tracks.DecideMode(V("hevc"), A(1, "aac", null), null, 35));
        Assert.Equal("transcode", Tracks.DecideMode(V(pix: "yuv420p10le"), A(1, "aac", null), null, 35));
        Assert.Equal("transcode", Tracks.DecideMode(V(bitrate: 29_000_000), A(1, "aac", null), null, 35));
        Assert.Equal("transcode", Tracks.DecideMode(V(bitrate: null), A(1, "aac", null), 40_000_000, 35));
        Assert.Equal("copy", Tracks.DecideMode(V(bitrate: 27_000_000), A(1, "aac", null), 40_000_000, 35));
        Assert.Equal("transcode", Tracks.DecideMode(V(), A(1, "aac", null), null, 35, burn: true));
        Assert.Equal("audio", Tracks.DecideMode(V(), A(1, "aac", null), null, 35, forced: "audio"));
        Assert.Equal("transcode", Tracks.DecideMode(null, A(1, "aac", null), null, 35));
    }
}

public class LabelTests
{
    [Fact]
    public void EpisodeMovieOther()
    {
        var e = Labels.Episode("Show", 2, 3, "The Title");
        Assert.Equal(("The Title", "Show, S2", "S02E03 · The Title"), (e.Title, e.Group, e.Label));
        Assert.Equal("S01E10", Labels.Episode("Show", 1, 10, null).Label);
        var m = Labels.Movie("Heat", 1995);
        Assert.Equal(("Heat", "Movies", "Heat (1995)"), (m.Title, m.Group, m.Label));
        Assert.Equal("Heat (1995)", Labels.Movie("Heat (1995)", 1995).Label);
        Assert.Equal("Heat", Labels.Movie("Heat", null).Label);
        Assert.Equal("Clip", Labels.Other("Clip").Label);
    }
}

public class FfmpegArgsTests
{
    [Fact]
    public void ArgsMatchTheSpec()
    {
        var item = new PartyItem { Path = "/m/a.mkv", AudioIndex = 1, Mode = "copy", Iid = "i_aaaaaaaaaaaaaaaa" };
        var args = FfmpegArgs.Build(item, "http://127.0.0.1:1/tok", "/tmp/k/keyinfo", 3);
        var joined = string.Join(' ', args);
        Assert.DoesNotContain("Authorization", joined, StringComparison.Ordinal);
        Assert.True(args.IndexOf("-readrate") < args.IndexOf("-i"));
        Assert.Equal("3", args[args.IndexOf("-readrate") + 1]);
        Assert.Contains("0:a:1", args);
        Assert.Contains("periodic_rekey", args);
        Assert.Contains("mpegts", args);
        Assert.Contains("http://127.0.0.1:1/tok/seg_%06d.ts", args);
        Assert.Equal("http://127.0.0.1:1/tok/index.m3u8", args[^1]);
        Assert.DoesNotContain("-readrate", FfmpegArgs.Build(item, "http://x", "/k", null));
    }

    [Fact]
    public void BurnIn()
    {
        var image = FfmpegArgs.Build(new PartyItem { Path = "/m/a.mkv", Mode = "transcode", BurnSubIndex = 2 }, "http://x", "/k", null);
        Assert.Contains("[0:v:0][0:s:2]overlay[v]", image);
        var text = FfmpegArgs.Build(new PartyItem { Path = "/m/it's: a.mkv", Mode = "transcode", BurnSubIndex = 0, BurnSubText = true }, "http://x", "/k", null);
        Assert.Contains("[0:v:0]subtitles='/m/it\\'s\\: a.mkv':si=0[v]", text);
        Assert.DoesNotContain("0:v:0", text.Where((a, i) => i > 0 && text[i - 1] == "-map"));
    }
}

public class SchedulerTests
{
    private static List<PartyItem> Items(params string[] states) =>
        states.Select((s, n) => new PartyItem { Iid = $"i{n}", State = s }).ToList();

    [Fact]
    public void Window()
    {
        var iids = Enumerable.Range(0, 10).Select(n => $"i{n}").ToList();
        Assert.Equal(new[] { "i0", "i1", "i2" }, Scheduler.Window(iids, "i0", 2));
        Assert.Equal(new[] { "i4", "i5", "i6" }, Scheduler.Window(iids, "i4", 2));
        Assert.Equal(new[] { "i9" }, Scheduler.Window(iids, "i9", 2));
        Assert.Equal(new[] { "i0", "i1", "i2" }, Scheduler.Window(iids, null, 2));
        Assert.Equal(new[] { "i0", "i1", "i2" }, Scheduler.Window(iids, "gone", 2));
    }

    [Fact]
    public void CurrentFirstAndNeverPastTheWindow()
    {
        var q = Items(Enumerable.Repeat(JobState.Queued, 10).ToArray());
        for (var current = 0; current < 10; current++)
        {
            while (Scheduler.Next(q, $"i{current}", 2) is { } job)
            {
                var n = int.Parse(job.Iid[1..], System.Globalization.CultureInfo.InvariantCulture);
                Assert.InRange(n, current, current + 2);
                job.State = JobState.Done;
            }

            Assert.All(q.Skip(current + 3), i => Assert.Equal(JobState.Queued, i.State));
        }
    }

    [Fact]
    public void SkipsFailedAndBlocked()
    {
        Assert.Equal("i1", Scheduler.Next(Items(JobState.Failed, JobState.Queued, JobState.Queued), "i0", 2)?.Iid);
        Assert.Equal("i1", Scheduler.Next(Items(JobState.Blocked, JobState.Queued), "i0", 2)?.Iid);
        Assert.Null(Scheduler.Next(Items(JobState.Done, JobState.Done, JobState.Done, JobState.Queued), "i0", 2));
    }

    [Fact]
    public void RequeueBlockedWhenSpaceFreesAndEvictedInWindow()
    {
        var party = new PartyState { Items = Items(JobState.Done, JobState.Done, JobState.Blocked, JobState.Done) };
        var status = new RelayStatus
        {
            BytesUsed = 4000,
            CurrentIid = "i1",
            Items = new() { new() { Iid = "i0", Bytes = 0 }, new() { Iid = "i1", Bytes = 0 }, new() { Iid = "i2", Bytes = 0 }, new() { Iid = "i3", Bytes = 0 } },
        };
        Assert.True(Scheduler.Requeue(party, status, 1, new Dictionary<string, long> { ["i2"] = 5000 }));
        Assert.Equal(new[] { JobState.Done, JobState.Queued, JobState.Queued, JobState.Done }, party.Items.Select(i => i.State));

        party.Items[2].State = JobState.Blocked;
        status.BytesUsed = 6000;
        Scheduler.Requeue(party, status, 1, new Dictionary<string, long> { ["i2"] = 5000 });
        Assert.Equal(JobState.Blocked, party.Items[2].State);
    }
}

public class PeakTests
{
    [Fact]
    public void FindsBurstsThatAveragesHide()
    {
        var lines = Enumerable.Range(0, 120).Select(t => $"{t / 2.0:0.000},125000")
            .Concat(Enumerable.Range(0, 100).Select(t => $"{20 + (t / 10.0):0.000},550000"))
            .Concat(new[] { "N/A,100", "garbage", string.Empty });
        Assert.Equal(46, Math.Round(Peak.Mbps(string.Join('\n', lines))));
        Assert.Equal(0, Peak.Mbps(string.Empty));
    }

    [Fact]
    public void SamplesBigFiles()
    {
        Assert.DoesNotContain("-read_intervals", Peak.ProbeArgs("/m/a.mkv", 1_000_000, 3600));
        var big = Peak.ProbeArgs("/m/a.mkv", 20_000_000_000, 3600);
        var intervals = big[big.IndexOf("-read_intervals") + 1].Split(',');
        Assert.Equal(40, intervals.Length);
        Assert.Equal("90%+15", intervals[1]);
        Assert.Equal("/m/a.mkv", big[^1]);
    }
}
