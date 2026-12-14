using System;
using System.IO;

namespace Jellyfin.Plugin.WatchParty.Configuration;

/// <summary>
/// Settings that the server's environment may set instead of the settings page, so a
/// declarative install (NixOS) can supply the relay and a secret file without the key
/// ever being stored in Jellyfin's plugin configuration.
/// </summary>
public static class Overrides
{
    /// <summary>Relay base URL; wins over <see cref="PluginConfiguration.RelayUrl"/>.</summary>
    public const string RelayUrlVar = "WATCHPARTY_RELAY_URL";

    /// <summary>Path of a file holding HOST_API_KEY; wins over <see cref="PluginConfiguration.HostApiKey"/>.</summary>
    public const string HostApiKeyFileVar = "WATCHPARTY_HOST_API_KEY_FILE";

    /// <summary>systemd credential name (LoadCredential=) used when <see cref="HostApiKeyFileVar"/> is unset.</summary>
    public const string HostApiKeyCredential = "watchparty-host-api-key";

    private static readonly object Gate = new();
    private static (string Path, DateTime Mtime, string Key)? _cached;

    /// <summary>Gets the effective relay URL.</summary>
    /// <param name="config">The plugin configuration.</param>
    /// <param name="env">Environment lookup; defaults to the process environment.</param>
    /// <returns>The relay URL.</returns>
    public static string RelayUrl(PluginConfiguration config, Func<string, string?>? env = null)
    {
        var v = (env ?? Environment.GetEnvironmentVariable)(RelayUrlVar);
        return string.IsNullOrWhiteSpace(v) ? config.RelayUrl : v.Trim();
    }

    /// <summary>Gets the effective host API key, rereading the key file when it changes.</summary>
    /// <param name="config">The plugin configuration.</param>
    /// <param name="env">Environment lookup; defaults to the process environment.</param>
    /// <returns>The host API key.</returns>
    public static string HostApiKey(PluginConfiguration config, Func<string, string?>? env = null)
    {
        env ??= Environment.GetEnvironmentVariable;
        var path = env(HostApiKeyFileVar);
        if (string.IsNullOrWhiteSpace(path) && env("CREDENTIALS_DIRECTORY") is { Length: > 0 } creds)
        {
            var candidate = Path.Combine(creds, HostApiKeyCredential);
            path = File.Exists(candidate) ? candidate : null;
        }

        if (string.IsNullOrWhiteSpace(path))
        {
            return config.HostApiKey;
        }

        lock (Gate)
        {
            var mtime = File.GetLastWriteTimeUtc(path);
            if (_cached is { } c && c.Path == path && c.Mtime == mtime)
            {
                return c.Key;
            }

            var key = File.ReadAllText(path).Trim();
            _cached = (path, mtime, key);
            return key;
        }
    }
}
