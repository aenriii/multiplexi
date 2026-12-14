using System;
using System.IO;
using System.Net.Http;
using Jellyfin.Plugin.WatchParty.Uploads;
using Jellyfin.Plugin.WatchParty.Parties;
using Jellyfin.Plugin.WatchParty.Queueing;
using Jellyfin.Plugin.WatchParty.Relay;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Plugins;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WatchParty;

/// <summary>Registers the plugin's services.</summary>
public class PluginServiceRegistrator : IPluginServiceRegistrator
{
    /// <inheritdoc />
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // Settings are read through Plugin.Instance at use time, never captured.
        static Configuration.PluginConfiguration Config() => Plugin.Instance?.Configuration ?? new Configuration.PluginConfiguration();

        serviceCollection.AddHttpClient(RelayClient.HttpClientName, c =>
        {
            c.Timeout = TimeSpan.FromSeconds(120);
            // Cloudflare's Browser Integrity Check blocks some generic client User-Agents (error 1010).
            c.DefaultRequestHeaders.UserAgent.ParseAdd("Jellyfin-WatchParty/0.1");
        });
        serviceCollection.AddSingleton(sp => new PartyStore(Path.Combine(sp.GetRequiredService<IApplicationPaths>().DataPath, "watchparty")));
        serviceCollection.AddSingleton(sp => new RelayClient(sp.GetRequiredService<IHttpClientFactory>(), () => (Configuration.Overrides.RelayUrl(Config()), Configuration.Overrides.HostApiKey(Config()))));
        serviceCollection.AddSingleton(sp => new QueueBuilder(sp.GetRequiredService<ILibraryManager>()));
        serviceCollection.AddSingleton(sp => new JobWorker(
            sp.GetRequiredService<PartyStore>(),
            sp.GetRequiredService<RelayClient>(),
            sp.GetRequiredService<IMediaEncoder>(),
            sp.GetRequiredService<ILogger<JobWorker>>(),
            () => new WorkerSettings(Math.Clamp(Config().PrefireAhead, 0, 10), Math.Max(1, Config().PrefireReadrate), Math.Max(1, Config().UploadBudgetMbps))));
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<JobWorker>());
        serviceCollection.AddSingleton(sp => new PartyManager(
            sp.GetRequiredService<PartyStore>(),
            sp.GetRequiredService<RelayClient>(),
            sp.GetRequiredService<QueueBuilder>(),
            sp.GetRequiredService<JobWorker>(),
            () => Config().UploadBudgetMbps));
    }
}
