using System.Collections.Generic;
using System.IO;
using Jellyfin.Plugin.WatchParty.Configuration;
using Xunit;

namespace Jellyfin.Plugin.WatchParty.Tests;

public class OverridesTests
{
    [Fact]
    public void EnvironmentWinsOverSettings()
    {
        var keyFile = Path.GetTempFileName();
        try
        {
            File.WriteAllText(keyFile, "from-file\n");
            var env = new Dictionary<string, string?>
            {
                [Overrides.RelayUrlVar] = "https://relay.example",
                [Overrides.HostApiKeyFileVar] = keyFile,
            };
            var config = new PluginConfiguration { RelayUrl = "https://settings.example", HostApiKey = "from-settings" };
            Assert.Equal("https://relay.example", Overrides.RelayUrl(config, k => env.GetValueOrDefault(k)));
            Assert.Equal("from-file", Overrides.HostApiKey(config, k => env.GetValueOrDefault(k)));
        }
        finally
        {
            File.Delete(keyFile);
        }
    }

    [Fact]
    public void SystemdCredentialIsFound()
    {
        var dir = Directory.CreateTempSubdirectory().FullName;
        try
        {
            File.WriteAllText(Path.Combine(dir, Overrides.HostApiKeyCredential), "from-credential");
            var config = new PluginConfiguration { HostApiKey = "from-settings" };
            Assert.Equal("from-credential", Overrides.HostApiKey(config, k => k == "CREDENTIALS_DIRECTORY" ? dir : null));
            // a credentials directory without our credential leaves the settings in charge
            File.Delete(Path.Combine(dir, Overrides.HostApiKeyCredential));
            Assert.Equal("from-settings", Overrides.HostApiKey(config, k => k == "CREDENTIALS_DIRECTORY" ? dir : null));
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    [Fact]
    public void SettingsApplyWithoutEnvironment()
    {
        var config = new PluginConfiguration { RelayUrl = "https://settings.example", HostApiKey = "from-settings" };
        Assert.Equal("https://settings.example", Overrides.RelayUrl(config, _ => null));
        Assert.Equal("from-settings", Overrides.HostApiKey(config, _ => ""));
    }
}
