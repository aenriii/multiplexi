# nixos: installs the watch party plugin into services.jellyfin and hands it
# the relay url and host api key through the environment, so neither has to
# be pasted into the dashboard (the key never lands in jellyfin's config xml)
self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.jellyfin-watchparty;
  jellyfin = config.services.jellyfin;
  credential = "watchparty-host-api-key";
in
{
  options.services.jellyfin-watchparty = {
    enable = lib.mkEnableOption "the multiplexi watch party plugin for jellyfin";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.jellyfin-plugin-watchparty;
      defaultText = lib.literalExpression "multiplexi.packages.\${system}.jellyfin-plugin-watchparty";
      description = "The plugin package; its folder is copied into jellyfin's plugins directory.";
    };

    relayUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://party.example.com";
      description = "Relay base URL. When null, it is set on the plugin's settings page.";
    };

    hostApiKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      example = "/run/secrets/watchparty-host-api-key";
      description = ''
        File holding the relay's HOST_API_KEY, e.g. a sops-nix secret. systemd reads it as
        root and passes it to jellyfin as a credential, so it may stay root-only. When null,
        the key is set on the plugin's settings page.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = jellyfin.enable;
        message = "services.jellyfin-watchparty needs services.jellyfin.enable.";
      }
    ];

    systemd.services.jellyfin = {
      # jellyfin rewrites meta.json inside the plugin folder, so it gets a writable
      # copy rather than a store symlink; older versions are removed so only one loads
      preStart = lib.mkAfter ''
        plugins=${lib.escapeShellArg "${jellyfin.dataDir}/plugins"}
        dir="$plugins"/${lib.escapeShellArg cfg.package.pluginDir}
        mkdir -p "$plugins"
        find "$plugins" -mindepth 1 -maxdepth 1 -name 'Watch Party_*' ! -path "$dir" -exec rm -rf {} +
        mkdir -p "$dir"
        install -m644 ${cfg.package}/*.dll "$dir"/
      '';

      environment = lib.optionalAttrs (cfg.relayUrl != null) { WATCHPARTY_RELAY_URL = cfg.relayUrl; };

      # the plugin reads $CREDENTIALS_DIRECTORY/watchparty-host-api-key
      serviceConfig.LoadCredential = lib.mkIf (cfg.hostApiKeyFile != null) [
        "${credential}:${cfg.hostApiKeyFile}"
      ];
    };
  };
}
