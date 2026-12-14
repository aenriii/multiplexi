# nixos: programs.multiplexi for every user, config in $XDG_CONFIG_DIRS/multiplexi/config.toml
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
  configFile = toml.generate "multiplexi-config.toml" cfg.settings;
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
          upload_budget_mbps = 35;
        }
      '';
      description = ''
        System-wide defaults, written to {file}`/etc/xdg/multiplexi/config.toml`. Each user's
        {file}`$XDG_CONFIG_HOME/multiplexi/config.toml` (e.g. from the home manager module)
        overrides them key by key. Never put `api_key` here: the file is world-readable.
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

    # /etc/xdg for a plain XDG_CONFIG_DIRS; nixos usually sets it to profile paths
    # instead, which environment.etc doesn't reach, so it also goes in the system profile
    environment.etc."xdg/multiplexi/config.toml" = lib.mkIf (cfg.settings != { }) {
      source = configFile;
    };
    environment.pathsToLink = [ "/etc/xdg" ];
    environment.systemPackages = [
      cfg.package
    ]
    ++ lib.optional (cfg.settings != { }) (
      pkgs.runCommand "multiplexi-system-config" { } ''
        install -Dm644 ${configFile} $out/etc/xdg/multiplexi/config.toml
      ''
    );
  };
}
