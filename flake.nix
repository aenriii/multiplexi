{
  description = "multiplexi: watch party relay (Jellyfin plugin, Cloudflare relay, web app, host CLI)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    {
      # programs.multiplexi (system-wide CLI + /etc/xdg config)
      nixosModules.default = import ./nix/nixos-module.nix self;
      nixosModules.multiplexi = self.nixosModules.default;
      # services.jellyfin-watchparty (plugin + relay settings for services.jellyfin)
      nixosModules.jellyfin-watchparty = import ./nix/jellyfin-module.nix self;
      # programs.multiplexi (CLI + $XDG_CONFIG_HOME config)
      homeManagerModules.default = import ./nix/home-module.nix self;
      homeManagerModules.multiplexi = self.homeManagerModules.default;

      overlays.default = final: _prev: {
        multiplexi = final.callPackage ./nix/multiplexi.nix { };
        jellyfin-plugin-watchparty = final.callPackage ./nix/jellyfin-plugin.nix { };
      };
    }
    # nixpkgs 26.11 dropped x86_64-darwin, which eachDefaultSystem still lists
    // flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };
        python = pkgs.python3.withPackages (p: [ p.cryptography p.pytest ]);
      in
      {
        packages = {
          multiplexi = pkgs.callPackage ./nix/multiplexi.nix { };
          default = self.packages.${system}.multiplexi;
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          jellyfin-plugin-watchparty = pkgs.callPackage ./nix/jellyfin-plugin.nix { };
        };

        checks = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          vm = import ./nix/vm-test.nix self { inherit pkgs; };
        };

        apps.default = flake-utils.lib.mkApp { drv = self.packages.${system}.multiplexi; };

        devShells.default = pkgs.mkShell {
          packages = [
            # worker + web app (wrangler, vite, hls.js come from npm)
            pkgs.nodejs_24

            # plugin: deaddove runs Jellyfin 12.2.0, which targets net10.0
            pkgs.dotnet-sdk_10

            # host CLI and encoding spike; jellyfin-ffmpeg matches deaddove's
            # bundled build (8.1.3-Jellyfin)
            python
            pkgs.uv
            pkgs.jellyfin-ffmpeg
          ];

          DOTNET_CLI_TELEMETRY_OPTOUT = "1";
          DOTNET_NOLOGO = "1";
        };
      });
}
