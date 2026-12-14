using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.WatchParty.Parties;

/// <summary>Upload job states.</summary>
public static class JobState
{
    /// <summary>Waiting for the upload window.</summary>
    public const string Queued = "queued";

    /// <summary>ffmpeg is uploading it.</summary>
    public const string Running = "running";

    /// <summary>Fully uploaded.</summary>
    public const string Done = "done";

    /// <summary>Failed twice.</summary>
    public const string Failed = "failed";

    /// <summary>The relay ran out of room (507).</summary>
    public const string Blocked = "blocked";
}

/// <summary>A party as the plugin stores it. The key lives in a separate file.</summary>
public sealed class PartyState
{
    /// <summary>Gets or sets the party id.</summary>
    public string Pid { get; set; } = string.Empty;

    /// <summary>Gets or sets the end time, unix ms.</summary>
    public long EndsAt { get; set; }

    /// <summary>Gets or sets a value indicating whether the queue auto-advances.</summary>
    public bool Autoadvance { get; set; } = true;

    /// <summary>Gets or sets the creation time, unix ms.</summary>
    public long CreatedAt { get; set; }

    /// <summary>Gets or sets the queue, in play order.</summary>
    public List<PartyItem> Items { get; set; } = new();
}

/// <summary>One queued item and its upload job.</summary>
public sealed class PartyItem
{
    /// <summary>Gets or sets the relay item id.</summary>
    public string Iid { get; set; } = string.Empty;

    /// <summary>Gets or sets the Jellyfin item id.</summary>
    public Guid ItemId { get; set; }

    /// <summary>Gets or sets the media file path.</summary>
    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets the duration in seconds.</summary>
    public double DurationS { get; set; }

    /// <summary>Gets or sets the audio stream, as an index among the file's audio streams.</summary>
    public int? AudioIndex { get; set; }

    /// <summary>Gets or sets the chosen audio language, for display.</summary>
    public string? AudioLang { get; set; }

    /// <summary>Gets or sets the encoding mode: copy, audio or transcode.</summary>
    public string Mode { get; set; } = "copy";

    /// <summary>Gets or sets a value indicating whether the mode was chosen automatically (and may be upgraded to transcode).</summary>
    public bool ModeAuto { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the source's peak bitrate has been checked.</summary>
    public bool PeakChecked { get; set; }

    /// <summary>Gets or sets the subtitle tracks to upload.</summary>
    public List<SubtitleSource> Subs { get; set; } = new();

    /// <summary>Gets or sets the subtitle stream to burn in, as an index among subtitle streams.</summary>
    public int? BurnSubIndex { get; set; }

    /// <summary>Gets or sets a value indicating whether the burned-in subtitle is text (else image).</summary>
    public bool BurnSubText { get; set; }

    /// <summary>Gets or sets the plaintext metadata sent encrypted to the relay.</summary>
    public ItemMeta Meta { get; set; } = new();

    /// <summary>Gets or sets the job state.</summary>
    public string State { get; set; } = JobState.Queued;

    /// <summary>Gets or sets failed attempts so far.</summary>
    public int Attempts { get; set; }

    /// <summary>Gets or sets a value indicating whether subtitles are on the relay.</summary>
    public bool SubsUploaded { get; set; }

    /// <summary>Gets or sets segments uploaded by the current or last job.</summary>
    public int Segments { get; set; }

    /// <summary>Gets or sets seconds uploaded by the current or last job.</summary>
    public double BufferedTo { get; set; }

    /// <summary>Gets or sets the last error, if any.</summary>
    public string? Error { get; set; }
}

/// <summary>A subtitle track to extract: embedded (stream index) or an external file.</summary>
public sealed class SubtitleSource
{
    /// <summary>Gets or sets the language code used in sub_{lang}.vtt.enc.</summary>
    public string Lang { get; set; } = string.Empty;

    /// <summary>Gets or sets the index among the file's subtitle streams, for embedded tracks.</summary>
    public int? StreamIndex { get; set; }

    /// <summary>Gets or sets the external subtitle file, for sidecar tracks.</summary>
    public string? ExternalPath { get; set; }
}

/// <summary>Queue metadata; encrypted with the meta key before it leaves the server.</summary>
public sealed class ItemMeta
{
    /// <summary>Gets or sets the title.</summary>
    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    /// <summary>Gets or sets the group, e.g. "Show, S2".</summary>
    [JsonPropertyName("group")]
    public string Group { get; set; } = string.Empty;

    /// <summary>Gets or sets the label, e.g. "S02E03 · Episode title".</summary>
    [JsonPropertyName("label")]
    public string Label { get; set; } = string.Empty;

    /// <summary>Gets or sets the uploaded subtitle languages.</summary>
    [JsonPropertyName("subs")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<string>? Subs { get; set; }
}
