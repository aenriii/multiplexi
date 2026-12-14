using System;
using System.Collections.Generic;
using Jellyfin.Plugin.WatchParty.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.WatchParty;

/// <summary>Watch Party: encrypted HLS to a Cloudflare relay, synced in the browser.</summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    /// <summary>Initializes a new instance of the <see cref="Plugin"/> class.</summary>
    /// <param name="applicationPaths">Application paths.</param>
    /// <param name="xmlSerializer">XML serializer.</param>
    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    /// <summary>Gets the running plugin instance.</summary>
    public static Plugin? Instance { get; private set; }

    /// <inheritdoc />
    public override string Name => "Watch Party";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("5f0f7160-c54e-4c61-818a-d788d4b836c6");

    /// <inheritdoc />
    public override string Description => "Host synced watch parties through an encrypted Cloudflare relay.";

    /// <inheritdoc />
    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = "WatchPartySettings",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
            },
            new PluginPageInfo
            {
                Name = "WatchPartyHost",
                DisplayName = "Watch Party",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.hostPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "groups",
            },
        };
    }
}
