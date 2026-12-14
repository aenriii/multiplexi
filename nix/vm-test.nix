# nix build .#checks.x86_64-linux.vm: jellyfin loads the plugin from the module,
# finds the key credential, and the system-wide cli reads its /etc/xdg config
self:
{ pkgs, ... }:
pkgs.testers.runNixOSTest {
  name = "multiplexi";

  nodes.machine = {
    imports = [
      self.nixosModules.jellyfin-watchparty
      self.nixosModules.multiplexi
    ];
    virtualisation.memorySize = 2048;
    # jellyfin refuses to start with under 2 GiB free in its data dir
    virtualisation.diskSize = 4096;

    services.jellyfin.enable = true;
    services.jellyfin-watchparty = {
      enable = true;
      relayUrl = "https://relay.invalid";
      hostApiKeyFile = "/etc/watchparty-key";
    };
    environment.etc."watchparty-key" = {
      text = "vm-test-key\n";
      mode = "0400";
    };

    programs.multiplexi = {
      enable = true;
      settings = {
        relay_url = "https://relay.invalid";
        api_key_file = "/etc/watchparty-key";
      };
    };
  };

  testScript = ''
    machine.wait_for_unit("jellyfin.service")
    machine.wait_for_open_port(8096)
    machine.wait_until_succeeds("journalctl -u jellyfin | grep -q 'Loaded plugin: Watch Party 0.1.0.0'", timeout=120)
    machine.succeed("test -f '/var/lib/jellyfin/plugins/Watch Party_0.1.0.0/Jellyfin.Plugin.WatchParty.dll'")
    # the key is root-only, yet the jellyfin user's service sees it as a credential
    pid = machine.succeed("systemctl show -p MainPID --value jellyfin").strip()
    machine.succeed(f"tr '\\0' '\\n' < /proc/{pid}/environ | grep -qx WATCHPARTY_RELAY_URL=https://relay.invalid")
    creds = machine.succeed(f"tr '\\0' '\\n' < /proc/{pid}/environ | sed -n 's/^CREDENTIALS_DIRECTORY=//p'").strip()
    machine.succeed(f"su -s /bin/sh jellyfin -c 'grep -qx vm-test-key {creds}/watchparty-host-api-key'")
    machine.fail("su -s /bin/sh jellyfin -c 'cat /etc/watchparty-key'")

    # an upgrade leaves exactly one plugin folder
    machine.succeed("mkdir -p '/var/lib/jellyfin/plugins/Watch Party_0.0.1.0'")
    machine.succeed("systemctl restart jellyfin")
    machine.wait_for_open_port(8096)
    machine.fail("test -e '/var/lib/jellyfin/plugins/Watch Party_0.0.1.0'")

    # the cli finds the system config through the profile's etc/xdg
    machine.succeed("test -f /run/current-system/sw/etc/xdg/multiplexi/config.toml")
    out = machine.succeed("XDG_CONFIG_DIRS=/run/current-system/sw/etc/xdg multiplexi status p_aaaaaaaaaaaaaaaaaaaaaaaaaa 2>&1 || true")
    assert "no relay URL" not in out and "no API key" not in out, out
    machine.succeed("multiplexi --help")
  '';
}
