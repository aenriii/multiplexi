# home manager: programs.multiplexi writes $XDG_CONFIG_HOME/multiplexi/config.toml
self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.multiplexi;
  toml = pkgs.formats.toml { };
in
{
  options.programs.multiplexi = {
    enable = lib.mkEnableOption "multiplexi, the watch party host CLI";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.multiplexi;
      defaultText = lib.literalExpression "multiplexi.packages.\${system}.multiplexi";
      description = "The multiplexi package to install.";
    };

    settings = lib.mkOption {
      inherit (toml) type;
      default = { };
      example = lib.literalExpression ''
        {
          relay_url = "https://party.example.com";
          api_key_file = "~/.config/multiplexi/host-api-key";
          audio_lang = "jpn";
          sub_langs = [ "eng" ];
          hours = 4;
        }
      '';
      description = ''
        Written to {file}`$XDG_CONFIG_HOME/multiplexi/config.toml`. Keys: `relay_url`,
        `api_key_file`, `upload_budget_mbps`, `prefire_readrate`, `prefire_ahead`, and the
        defaults `hours`, `autoadvance`, `audio_lang`, `sub_langs` and `mode`, which flags
        override. Give the host API key as `api_key_file`, never `api_key`: the config file
        lives in the world-readable nix store.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !(cfg.settings ? api_key);
        message = "programs.multiplexi.settings.api_key would put the host API key in the nix store; use api_key_file.";
      }
    ];

    home.packages = [ cfg.package ];

    xdg.configFile."multiplexi/config.toml" = lib.mkIf (cfg.settings != { }) {
      source = toml.generate "multiplexi-config.toml" cfg.settings;
    };
  };
}
