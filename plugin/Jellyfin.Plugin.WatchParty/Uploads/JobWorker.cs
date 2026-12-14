using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WatchParty.Crypto;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Relay;
using MediaBrowser.Controller.MediaEncoding;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WatchParty.Uploads;

/// <summary>Worker settings, read fresh each time.</summary>
/// <param name="PrefireAhead">Items past the current one that may upload.</param>
/// <param name="PrefireReadrate">Readrate for prefire jobs.</param>
/// <param name="UploadBudgetMbps">Upload budget; copy is only kept when the source's peaks fit 80% of it.</param>
public sealed record WorkerSettings(int PrefireAhead, double PrefireReadrate, double UploadBudgetMbps);

/// <summary>
/// Runs one ffmpeg upload job at a time across all parties: the relay's current
/// item first, then the next PrefireAhead. Retries a failed item once, pauses
/// on 507, and drops parties the relay no longer knows.
/// </summary>
public sealed class JobWorker : BackgroundService
{
    private const int MaxAttempts = 2;
    private static readonly TimeSpan Poll = TimeSpan.FromSeconds(10);

    private readonly PartyStore _store;
    private readonly RelayClient _relay;
    private readonly IMediaEncoder _encoder;
    private readonly ILogger<JobWorker> _log;
    private readonly Func<WorkerSettings> _settings;
    private readonly ConcurrentDictionary<string, (RelayStatus Status, DateTime At)> _status = new();
    private readonly ConcurrentDictionary<string, int> _gone = new();
    private readonly ConcurrentDictionary<string, long> _blockedAt = new();
    private readonly object _runningLock = new();
    private (string Pid, string Iid, CancellationTokenSource Cts)? _running;
    private bool _readrate = true;

    /// <summary>Initializes a new instance of the <see cref="JobWorker"/> class.</summary>
    /// <param name="store">Party store.</param>
    /// <param name="relay">Relay client.</param>
    /// <param name="encoder">Jellyfin's media encoder (for the bundled ffmpeg).</param>
    /// <param name="log">Logger.</param>
    /// <param name="settings">Current settings.</param>
    public JobWorker(PartyStore store, RelayClient relay, IMediaEncoder encoder, ILogger<JobWorker> log, Func<WorkerSettings> settings)
    {
        _store = store;
        _relay = relay;
        _encoder = encoder;
        _log = log;
        _settings = settings;
    }

    /// <summary>Cancels the running job if it belongs to this party (and item, if given).</summary>
    /// <param name="pid">Party id.</param>
    /// <param name="iid">Item id, or null for any item of the party.</param>
    public void Cancel(string pid, string? iid)
    {
        lock (_runningLock)
        {
            if (_running is { } r && r.Pid == pid && (iid is null || r.Iid == iid))
            {
                r.Cts.Cancel();
            }
        }
    }

    /// <inheritdoc />
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Anything interrupted by a restart starts over from the beginning.
        foreach (var p in _store.List())
        {
            _store.Update(p.Pid, s =>
            {
                s.Items.Where(i => i.State is JobState.Running or JobState.Blocked).ToList().ForEach(i => i.State = JobState.Queued);
                return true;
            });
        }

        await using var proxy = new UploadProxy((pid, iid, file, body, ct) => _relay.PutFile(pid, iid, file, body, ct));
        var checkedReadrate = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!checkedReadrate && !string.IsNullOrEmpty(_encoder.EncoderPath))
                {
                    _readrate = await SupportsReadrate(stoppingToken).ConfigureAwait(false);
                    checkedReadrate = true;
                }

                if (!await RunNext(proxy, stoppingToken).ConfigureAwait(false))
                {
                    await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception e)
            {
                _log.LogWarning(e, "Watch Party worker error");
                await Task.Delay(Poll, stoppingToken).ConfigureAwait(false);
            }
        }
    }

    private async Task<RelayStatus?> Status(string pid, bool fresh, CancellationToken ct)
    {
        if (!fresh && _status.TryGetValue(pid, out var cached) && DateTime.UtcNow - cached.At < Poll)
        {
            return cached.Status;
        }

        var s = await _relay.Status(pid, ct).ConfigureAwait(false);
        if (s is null)
        {
            _status.TryRemove(pid, out _);
            return null;
        }

        _gone.TryRemove(pid, out _);
        _status[pid] = (s, DateTime.UtcNow);
        return s;
    }

    private async Task<bool> RunNext(UploadProxy proxy, CancellationToken ct)
    {
        if (!_relay.Configured || string.IsNullOrEmpty(_encoder.EncoderPath))
        {
            return false;
        }

        var ahead = _settings().PrefireAhead;
        foreach (var party in _store.List())
        {
            var status = await Status(party.Pid, false, ct).ConfigureAwait(false);
            if (status is null)
            {
                // Ended or expired on the relay. Require a few misses before deleting K.
                if (_gone.AddOrUpdate(party.Pid, 1, (_, n) => n + 1) >= 3)
                {
                    _log.LogInformation("Watch Party {Pid} is gone from the relay; deleting its key", party.Pid);
                    _store.Delete(party.Pid);
                    _gone.TryRemove(party.Pid, out _);
                }

                continue;
            }

            var blocked = party.Items.Where(i => _blockedAt.ContainsKey(i.Iid)).ToDictionary(i => i.Iid, i => _blockedAt[i.Iid]);
            _store.Update(party.Pid, p => Scheduler.Requeue(p, status, ahead, blocked));
            var current = _store.Get(party.Pid);
            var next = current is null ? null : Scheduler.Next(current.Items, status.CurrentIid, ahead);
            if (next is not null)
            {
                await RunJob(current!, next, next.Iid == status.CurrentIid || status.CurrentIid is null, proxy, ct).ConfigureAwait(false);
                return true;
            }
        }

        return false;
    }

    private void SetItem(string pid, string iid, Action<PartyItem> change) =>
        _store.Update(pid, p =>
        {
            if (p.Items.FirstOrDefault(i => i.Iid == iid) is { } item)
            {
                change(item);
            }

            return true;
        });

    private async Task RunJob(PartyState party, PartyItem item, bool isCurrent, UploadProxy proxy, CancellationToken stoppingToken)
    {
        var pid = party.Pid;
        var k = _store.GetKey(pid);
        if (k is null)
        {
            return;
        }

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        lock (_runningLock)
        {
            _running = (pid, item.Iid, cts);
        }

        SetItem(pid, item.Iid, i =>
        {
            i.State = JobState.Running;
            i.Segments = 0;
            i.BufferedTo = 0;
            i.Error = null;
        });
        var outcome = JobState.Queued; // anything unexpected, including shutdown, restarts the item later
        var tmp = Directory.CreateTempSubdirectory("watchparty-"); // mode 700
        var (baseUrl, job) = proxy.Register(pid, item.Iid);
        Process? proc = null;
        try
        {
            var keyPath = Path.Combine(tmp.FullName, "item.key");
            var keyinfo = Path.Combine(tmp.FullName, "keyinfo");
            WritePrivate(keyPath, PartyCrypto.DeriveItemKey(k, pid, item.Iid));
            WritePrivate(keyinfo, Encoding.UTF8.GetBytes($"partykey:{item.Iid}\n{keyPath}\n"));

            if (item.Subs.Count > 0 && !item.SubsUploaded)
            {
                // Before the video, so viewers find them when the item loads.
                if (!await UploadSubtitles(pid, item, k, cts.Token).ConfigureAwait(false))
                {
                    _blockedAt[item.Iid] = (await Status(pid, true, cts.Token).ConfigureAwait(false))?.BytesUsed ?? 0;
                    outcome = JobState.Blocked;
                    return;
                }

                SetItem(pid, item.Iid, i => i.SubsUploaded = true);
            }

            if (item.ModeAuto && item.Mode is "copy" or "audio" && !item.PeakChecked)
            {
                var peak = await ScanPeak(item, cts.Token).ConfigureAwait(false);
                var budget = _settings().UploadBudgetMbps;
                if (peak > 0.8 * budget)
                {
                    _log.LogInformation("Watch Party {Pid}: {Label} peaks at {Peak:0} Mb/s, over 80% of the {Budget} Mb/s budget; transcoding", pid, item.Meta.Label, peak, budget);
                    item.Mode = "transcode";
                }

                var mode = item.Mode;
                SetItem(pid, item.Iid, i =>
                {
                    i.Mode = mode;
                    i.PeakChecked = true;
                });
            }

            var readrate = isCurrent || !_readrate ? (double?)null : _settings().PrefireReadrate;
            var psi = new ProcessStartInfo(_encoder.EncoderPath) { UseShellExecute = false, RedirectStandardError = true, RedirectStandardOutput = true };
            foreach (var a in FfmpegArgs.Build(item, baseUrl, keyinfo, readrate))
            {
                psi.ArgumentList.Add(a);
            }

            _log.LogInformation("Watch Party {Pid}: uploading {Label} ({Mode}{Prefire})", pid, item.Meta.Label, item.Mode, readrate is null ? string.Empty : ", prefire");
            proc = Process.Start(psi) ?? throw new InvalidOperationException("could not start ffmpeg");
            var stderr = new StringBuilder();
            var stderrTask = Task.Run(async () =>
            {
                string? line;
                while ((line = await proc.StandardError.ReadLineAsync().ConfigureAwait(false)) is not null)
                {
                    if (stderr.Length < 8192)
                    {
                        stderr.AppendLine(line);
                    }
                }
            });
            _ = proc.StandardOutput.BaseStream.CopyToAsync(Stream.Null);

            var nextPoll = DateTime.UtcNow + Poll;
            var preempted = false;
            while (!proc.HasExited)
            {
                await Task.WhenAny(proc.WaitForExitAsync(cts.Token), Task.Delay(1000, cts.Token)).ConfigureAwait(false);
                if (cts.IsCancellationRequested)
                {
                    break;
                }

                SetItem(pid, item.Iid, i =>
                {
                    i.Segments = job.Segments;
                    i.BufferedTo = job.BufferedTo;
                });
                if (job.Blocked || job.Error is not null)
                {
                    break;
                }

                if (DateTime.UtcNow >= nextPoll)
                {
                    nextPoll = DateTime.UtcNow + Poll;
                    var status = await Status(pid, true, cts.Token).ConfigureAwait(false);
                    var latest = _store.Get(pid);
                    var best = status is null || latest is null ? null : Scheduler.Next(latest.Items, status.CurrentIid, _settings().PrefireAhead);
                    if (status is null || (best is not null && best.Iid != item.Iid))
                    {
                        preempted = true;
                        proxy.Unregister(baseUrl); // drop its remaining uploads
                        break;
                    }
                }
            }

            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
            }

            await proc.WaitForExitAsync(CancellationToken.None).ConfigureAwait(false);
            await stderrTask.ConfigureAwait(false);
            if (cts.IsCancellationRequested)
            {
                return; // removed, ended, or shutting down: outcome stays queued
            }

            await proxy.Flush(cts.Token).ConfigureAwait(false);
            SetItem(pid, item.Iid, i =>
            {
                i.Segments = job.Segments;
                i.BufferedTo = job.BufferedTo;
            });

            if (job.Blocked)
            {
                _blockedAt[item.Iid] = (await Status(pid, true, cts.Token).ConfigureAwait(false))?.BytesUsed ?? 0;
                outcome = JobState.Blocked;
                _log.LogWarning("Watch Party {Pid}: relay storage full; pausing uploads", pid);
            }
            else if (preempted)
            {
                outcome = JobState.Queued;
            }
            else if (proc.ExitCode == 0 && job.Error is null)
            {
                outcome = JobState.Done;
                _blockedAt.TryRemove(item.Iid, out _);
            }
            else if (job.Error is { } err && err.Contains(" 413 ", StringComparison.Ordinal) && item.Mode != "transcode" && item.ModeAuto)
            {
                // A segment over the relay's 32 MiB limit: the source bursts too hard to copy.
                SetItem(pid, item.Iid, i => i.Mode = "transcode");
                outcome = JobState.Queued;
                _log.LogWarning("Watch Party {Pid}: {Label} made a segment too large to upload; retrying as transcode", pid, item.Meta.Label);
            }
            else
            {
                var attempts = item.Attempts + 1;
                var why = job.Error ?? stderr.ToString().Trim().Split('\n').LastOrDefault() ?? $"ffmpeg exit {proc.ExitCode}";
                SetItem(pid, item.Iid, i =>
                {
                    i.Attempts = attempts;
                    i.Error = why;
                });
                outcome = attempts < MaxAttempts ? JobState.Queued : JobState.Failed;
                _log.LogWarning("Watch Party {Pid}: {Label} failed ({Why}); {Next}", pid, item.Meta.Label, why, outcome == JobState.Failed ? "giving up" : "retrying from the start");
            }
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
        }
        catch (RelayException e)
        {
            SetItem(pid, item.Iid, i =>
            {
                i.Attempts++;
                i.Error = e.Message;
            });
            outcome = (_store.Get(pid)?.Items.FirstOrDefault(i => i.Iid == item.Iid)?.Attempts ?? MaxAttempts) < MaxAttempts ? JobState.Queued : JobState.Failed;
        }
        finally
        {
            if (proc is { HasExited: false })
            {
                proc.Kill(entireProcessTree: true);
            }

            proc?.Dispose();
            proxy.Unregister(baseUrl);
            DeletePrivateDir(tmp);
            lock (_runningLock)
            {
                _running = null;
            }

            SetItem(pid, item.Iid, i => i.State = outcome);
        }
    }

    /// <summary>Extracts, encrypts and uploads text subtitles. False if the relay is full.</summary>
    private async Task<bool> UploadSubtitles(string pid, PartyItem item, byte[] k, CancellationToken ct)
    {
        var metaKey = PartyCrypto.DeriveMetaKey(k, pid);
        foreach (var sub in item.Subs)
        {
            var psi = new ProcessStartInfo(_encoder.EncoderPath) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var a in FfmpegArgs.Subtitle(item, sub))
            {
                psi.ArgumentList.Add(a);
            }

            using var proc = Process.Start(psi) ?? throw new InvalidOperationException("could not start ffmpeg");
            using var ms = new MemoryStream();
            var errTask = proc.StandardError.ReadToEndAsync(ct);
            await proc.StandardOutput.BaseStream.CopyToAsync(ms, ct).ConfigureAwait(false);
            await proc.WaitForExitAsync(ct).ConfigureAwait(false);
            var err = await errTask.ConfigureAwait(false);
            if (proc.ExitCode != 0)
            {
                _log.LogWarning("Watch Party {Pid}: could not extract {Lang} subtitles for {Label}: {Err}", pid, sub.Lang, item.Meta.Label, err.Trim());
                continue;
            }

            var blob = Encoding.ASCII.GetBytes(PartyCrypto.SealBlob(metaKey, ms.ToArray()));
            var (status, body) = await _relay.PutFile(pid, item.Iid, $"sub_{sub.Lang}.vtt.enc", blob, ct).ConfigureAwait(false);
            if (status == 507)
            {
                return false;
            }

            if (status >= 300)
            {
                throw new RelayException(status, body);
            }
        }

        return true;
    }

    private async Task<double> ScanPeak(PartyItem item, CancellationToken ct)
    {
        var probe = string.IsNullOrEmpty(_encoder.ProbePath) ? "ffprobe" : _encoder.ProbePath;
        var psi = new ProcessStartInfo(probe) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var a in Peak.ProbeArgs(item.Path, new FileInfo(item.Path).Length, item.DurationS))
        {
            psi.ArgumentList.Add(a);
        }

        using var proc = Process.Start(psi);
        if (proc is null)
        {
            return 0;
        }

        var errTask = proc.StandardError.ReadToEndAsync(ct);
        var csv = await proc.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false);
        await errTask.ConfigureAwait(false);
        await proc.WaitForExitAsync(ct).ConfigureAwait(false);
        return Peak.Mbps(csv);
    }

    private async Task<bool> SupportsReadrate(CancellationToken ct)
    {
        var psi = new ProcessStartInfo(_encoder.EncoderPath) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        psi.ArgumentList.Add("-hide_banner");
        psi.ArgumentList.Add("-h");
        psi.ArgumentList.Add("long");
        using var proc = Process.Start(psi);
        if (proc is null)
        {
            return false;
        }

        var errTask = proc.StandardError.ReadToEndAsync(ct);
        var help = await proc.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false);
        await errTask.ConfigureAwait(false);
        await proc.WaitForExitAsync(ct).ConfigureAwait(false);
        var ok = help.Split('\n').Any(l => l.TrimStart().StartsWith("-readrate ", StringComparison.Ordinal));
        if (!ok)
        {
            _log.LogWarning("Watch Party: this ffmpeg has no -readrate; prefire jobs will run unthrottled");
        }

        return ok;
    }

    private static void WritePrivate(string path, byte[] data)
    {
        using var f = new FileStream(path, new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            UnixCreateMode = OperatingSystem.IsWindows() ? null : UnixFileMode.UserRead | UnixFileMode.UserWrite,
        });
        f.Write(data);
    }

    private static void DeletePrivateDir(DirectoryInfo dir)
    {
        try
        {
            foreach (var f in dir.GetFiles())
            {
                File.WriteAllBytes(f.FullName, RandomNumberGenerator.GetBytes((int)Math.Min(f.Length, 4096)));
            }

            dir.Delete(true);
        }
        catch (IOException)
        {
        }
    }
}
