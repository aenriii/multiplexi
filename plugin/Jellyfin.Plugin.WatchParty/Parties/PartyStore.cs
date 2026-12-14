using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;

namespace Jellyfin.Plugin.WatchParty.Parties;

/// <summary>
/// Parties on disk: {dir}/{pid}.json for state and {dir}/{pid}.key (mode 600)
/// for K. All access goes through one lock; callers get copies.
/// </summary>
public sealed class PartyStore
{
    private const UnixFileMode PrivateFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private const UnixFileMode PrivateDir = PrivateFile | UnixFileMode.UserExecute;
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    private readonly string _dir;
    private readonly object _lock = new();
    private readonly Dictionary<string, PartyState> _parties = new();

    /// <summary>Initializes a new instance of the <see cref="PartyStore"/> class.</summary>
    /// <param name="dir">Directory for party files.</param>
    public PartyStore(string dir)
    {
        _dir = dir;
        Directory.CreateDirectory(dir);
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(dir, PrivateDir);
        }

        foreach (var path in Directory.GetFiles(dir, "p_*.json"))
        {
            var state = JsonSerializer.Deserialize<PartyState>(File.ReadAllText(path), Json);
            if (state is not null && Ids.IsPid(state.Pid))
            {
                _parties[state.Pid] = state;
            }
        }
    }

    /// <summary>Gets copies of all parties, oldest first.</summary>
    /// <returns>The parties.</returns>
    public IReadOnlyList<PartyState> List()
    {
        lock (_lock)
        {
            return _parties.Values.OrderBy(p => p.CreatedAt).Select(Clone).ToList();
        }
    }

    /// <summary>Gets a copy of one party.</summary>
    /// <param name="pid">Party id.</param>
    /// <returns>The party, or null.</returns>
    public PartyState? Get(string pid)
    {
        lock (_lock)
        {
            return _parties.TryGetValue(pid, out var p) ? Clone(p) : null;
        }
    }

    /// <summary>Adds a new party and its key.</summary>
    /// <param name="state">Party state.</param>
    /// <param name="k">Master key.</param>
    public void Add(PartyState state, byte[] k)
    {
        lock (_lock)
        {
            using (var f = new FileStream(KeyPath(state.Pid), new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, UnixCreateMode = OperatingSystem.IsWindows() ? null : PrivateFile }))
            {
                f.Write(k);
            }

            _parties[state.Pid] = Clone(state);
            Persist(state);
        }
    }

    /// <summary>Changes a party under the lock and saves it.</summary>
    /// <typeparam name="T">Result type.</typeparam>
    /// <param name="pid">Party id.</param>
    /// <param name="change">Change to apply; its result is returned.</param>
    /// <returns>The change's result, or default if there is no such party.</returns>
    public T? Update<T>(string pid, Func<PartyState, T> change)
    {
        lock (_lock)
        {
            if (!_parties.TryGetValue(pid, out var p))
            {
                return default;
            }

            var result = change(p);
            Persist(p);
            return result;
        }
    }

    /// <summary>Reads a party's key.</summary>
    /// <param name="pid">Party id.</param>
    /// <returns>K, or null.</returns>
    public byte[]? GetKey(string pid)
    {
        var path = KeyPath(pid);
        return File.Exists(path) ? File.ReadAllBytes(path) : null;
    }

    /// <summary>Deletes a party's state and overwrites then deletes its key.</summary>
    /// <param name="pid">Party id.</param>
    public void Delete(string pid)
    {
        lock (_lock)
        {
            _parties.Remove(pid);
            var key = KeyPath(pid);
            if (File.Exists(key))
            {
                File.WriteAllBytes(key, RandomNumberGenerator.GetBytes(32));
                File.Delete(key);
            }

            File.Delete(StatePath(pid));
        }
    }

    private string StatePath(string pid) => Path.Combine(_dir, $"{Ids.CheckPid(pid)}.json");

    private string KeyPath(string pid) => Path.Combine(_dir, $"{Ids.CheckPid(pid)}.key");

    private void Persist(PartyState state)
    {
        var path = StatePath(state.Pid);
        var tmp = path + ".tmp";
        using (var f = new FileStream(tmp, new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write, UnixCreateMode = OperatingSystem.IsWindows() ? null : PrivateFile }))
        {
            JsonSerializer.Serialize(f, state, Json);
        }

        File.Move(tmp, path, overwrite: true);
    }

    private static PartyState Clone(PartyState p) => JsonSerializer.Deserialize<PartyState>(JsonSerializer.Serialize(p, Json), Json)!;
}

/// <summary>Party and item ids.</summary>
public static class Ids
{
    private const string B32 = "abcdefghijklmnopqrstuvwxyz234567";

    /// <summary>Generates p_ + 26 base32 chars (128+ bits).</summary>
    /// <returns>A new party id.</returns>
    public static string NewPid() => "p_" + Random(26);

    /// <summary>Generates i_ + 16 base32 chars.</summary>
    /// <returns>A new item id.</returns>
    public static string NewIid() => "i_" + Random(16);

    /// <summary>Checks a party id's format.</summary>
    /// <param name="pid">Candidate.</param>
    /// <returns>True if valid.</returns>
    public static bool IsPid(string? pid) => pid is { Length: 28 } && pid.StartsWith("p_", StringComparison.Ordinal) && pid[2..].All(B32.Contains);

    /// <summary>Checks an item id's format.</summary>
    /// <param name="iid">Candidate.</param>
    /// <returns>True if valid.</returns>
    public static bool IsIid(string? iid) => iid is { Length: 18 } && iid.StartsWith("i_", StringComparison.Ordinal) && iid[2..].All(B32.Contains);

    /// <summary>Returns the pid, or throws if it is malformed (it ends up in file paths).</summary>
    /// <param name="pid">Party id.</param>
    /// <returns>The same pid.</returns>
    public static string CheckPid(string pid) => IsPid(pid) ? pid : throw new ArgumentException("bad party id", nameof(pid));

    private static string Random(int n)
    {
        var chars = new char[n];
        for (var i = 0; i < n; i++)
        {
            chars[i] = B32[RandomNumberGenerator.GetInt32(32)];
        }

        return new string(chars);
    }
}
