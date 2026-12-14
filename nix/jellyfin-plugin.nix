# the jellyfin plugin, as the folder jellyfin expects under <datadir>/plugins
{
  lib,
  buildDotnetModule,
  dotnetCorePackages,
}:
buildDotnetModule rec {
  pname = "jellyfin-plugin-watchparty";
  # keep in step with AssemblyVersion in the csproj
  version = "0.1.0.0";

  src = lib.fileset.toSource {
    root = ../plugin/Jellyfin.Plugin.WatchParty;
    fileset = lib.fileset.difference ../plugin/Jellyfin.Plugin.WatchParty (
      lib.fileset.unions [
        (lib.fileset.maybeMissing ../plugin/Jellyfin.Plugin.WatchParty/bin)
        (lib.fileset.maybeMissing ../plugin/Jellyfin.Plugin.WatchParty/obj)
      ]
    );
  };

  projectFile = "Jellyfin.Plugin.WatchParty.csproj";
  # regenerate after changing package references: nix build .#jellyfin-plugin-watchparty.fetch-deps && ./result nix/plugin-deps.json
  nugetDeps = ./plugin-deps.json;
  dotnet-sdk = dotnetCorePackages.sdk_10_0;

  # jellyfin supplies its own assemblies; the plugin folder holds only ours
  installPhase = ''
    runHook preInstall
    install -Dm644 bin/Release/net10.0/*/Jellyfin.Plugin.WatchParty.dll -t "$out"
    runHook postInstall
  '';

  passthru.pluginDir = "Watch Party_${version}";

  meta = {
    description = "Jellyfin plugin hosting encrypted watch parties through a Cloudflare relay";
    platforms = lib.platforms.linux;
  };
}
