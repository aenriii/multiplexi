using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.WatchParty.Configuration;

/// <summary>Plugin settings, edited on the plugin's settings page.</summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets the relay base URL, e.g. https://party.aenri.cc.</summary>
    public string RelayUrl { get; set; } = string.Empty;

    /// <summary>Gets or sets the relay's HOST_API_KEY.</summary>
    public string HostApiKey { get; set; } = string.Empty;

    /// <summary>Gets or sets the upload budget; sources above 80% of it are transcoded.</summary>
    public double UploadBudgetMbps { get; set; } = 35;

    /// <summary>Gets or sets the multiple of realtime prefire jobs read at.</summary>
    public double PrefireReadrate { get; set; } = 3;

    /// <summary>Gets or sets how many items past the current one may be uploaded.</summary>
    public int PrefireAhead { get; set; } = 2;
}
