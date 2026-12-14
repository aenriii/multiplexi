# `multiplexi`

a simple solution to an uncommon problem. low upload speed, but you want to
host watch parties via jellyfin, and you happen to have a cloudflare account?
look no further! `multiplexi` is an all-in-three solution for watch parties on
low-bandwidth hosts

## what?

`multiplexi` is a three-part software solution that allows a host's jellyfin
installation to send encrypted video chunks to a free cloudflare worker, and a
viewer to access those encrypted video chunks in a distributed watch party. a
simple free zero-knowledge cloudflare worker sits in the middle. it's meant for
people like me, who live in the middle of nowhere but still have the desire to
host watch parties despite the unbecoming lack of upload speed.

an optional cli, `multiplexi`, allows you to start the watch party process with
any video file, instead of using the jellyfin plugin.

## how it fits together

```
deaddove (jellyfin + plugin)  --encrypted HLS, once-->  cloudflare (worker + R2 + durable object)  -->  viewers' browsers
```

- **`plugin/`**: the jellyfin plugin. creates parties, picks tracks, runs ffmpeg
  and uploads encrypted MPEG-TS segments; hosts the **Watch Party** page in the
  dashboard
- **`worker/`**: the relay. stores ciphertext in R2 and keeps everyone in sync
  through one durable object per party
- **`web/`**: the viewer app, served by the worker. decrypts and plays locally
- **`tools/multiplexi.py`**: the `multiplexi` cli. hosts a party from plain video
  files, no jellyfin needed
- **`nix/`**: flake packages, plus nixos and home-manager modules for both hosts

the key only ever lives in the join link's `#k=` fragment, which browsers never
send to a server. cloudflare sees ciphertext, sizes and timing, nothing else.
anyone holding the join link can watch and control playback until the party
ends, so share it only with people you'd hand the remote to.

## first run

everything below runs inside the dev shell: `nix develop`.

### 1. cloudflare (once)

1. enable R2 in the cloudflare dashboard (R2 Object Storage → enable). wrangler
   can't do this step
2. create the bucket, and a backstop rule that deletes anything older than 2 days:
   ```sh
   cd worker && npm ci
   npx wrangler r2 bucket create watchparty
   npx wrangler r2 bucket lifecycle add watchparty expire-2d --expire-days 2 -y
   ```
3. build the viewer app and deploy:
   ```sh
   (cd ../web && npm ci && npx vite build)
   npx wrangler deploy -c ../wrangler.jsonc
   ```
   the worker answers on `https://party.aenri.cc` (the custom domain in
   `wrangler.jsonc`) once its certificate is issued, usually within a few minutes.
   until the next step it refuses every host request, which is the safe default
4. make a host API key and give it to the worker. it is kept in a mode-600
   file so it never lands in shell history or `ps`:
   ```sh
   mkdir -p ~/.config/multiplexi
   (umask 077; head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' > ~/.config/multiplexi/host-api-key)
   npx wrangler secret put HOST_API_KEY -c ../wrangler.jsonc < ~/.config/multiplexi/host-api-key
   ```

### 2. the jellyfin plugin

the plugin targets jellyfin 12.2 (`net10.0`, jellyfin 12.2.0 packages).

**on nixos**, import the flake's module into the system (or container) that runs
`services.jellyfin`:

```nix
# flake inputs: multiplexi.url = "git+file:///path/to/multiplexi";
{
  imports = [ inputs.multiplexi.nixosModules.jellyfin-watchparty ];
  services.jellyfin-watchparty = {
    enable = true;
    relayUrl = "https://party.aenri.cc";
    # e.g. a sops-nix secret; systemd hands it to jellyfin as a credential,
    # so it can stay root-only and never lands in jellyfin's config xml
    hostApiKeyFile = config.sops.secrets.watchparty-host-api-key.path;
  };
}
```

it copies the plugin into `<datadir>/plugins/Watch Party_<version>` before
jellyfin starts (removing older versions), sets `WATCHPARTY_RELAY_URL`, and loads
the key file as the systemd credential `watchparty-host-api-key`. those win over
the settings page; the tunables (upload budget, prefire) stay there.

**anywhere else**, build it and copy the dll in, then restart jellyfin:

```sh
nix build .#jellyfin-plugin-watchparty   # or: cd plugin/Jellyfin.Plugin.WatchParty && dotnet build -c Release
install -D -m 644 result/Jellyfin.Plugin.WatchParty.dll \
  "<jellyfin data dir>/plugins/Watch Party_0.1.0.0/Jellyfin.Plugin.WatchParty.dll"
```

then in the dashboard: **Plugins → Watch Party → Settings**, set the relay URL and
paste the host API key (or set `WATCHPARTY_RELAY_URL` and
`WATCHPARTY_HOST_API_KEY_FILE` in jellyfin's environment). jellyfin needs
outbound https to the relay; it stays tailnet-only otherwise.

### 3. the cli

`nix run .#multiplexi -- --help` from a checkout, or install it declaratively. home
manager writes `$XDG_CONFIG_HOME/multiplexi/config.toml`:

```nix
{
  imports = [ inputs.multiplexi.homeManagerModules.default ];
  programs.multiplexi = {
    enable = true;
    settings = {
      relay_url = "https://party.aenri.cc";
      api_key_file = "~/.config/multiplexi/host-api-key"; # never api_key: the store is world-readable
      audio_lang = "jpn";      # defaults for party/add; flags override them
      sub_langs = [ "eng" ];
      hours = 4;
    };
  };
}
```

the nixos module (`nixosModules.multiplexi`) has the same `programs.multiplexi`
options and writes `/etc/xdg/multiplexi/config.toml` as system-wide defaults;
each user's file overrides it key by key. without nix, `uv run
tools/multiplexi.py` works and reads the same files.

| config key | default | |
| --- | --- | --- |
| `relay_url` | none | also `MULTIPLEXI_RELAY_URL`, `--relay` |
| `api_key_file` | none | also `MULTIPLEXI_HOST_API_KEY_FILE`, `--api-key-file` |
| `upload_budget_mbps`, `prefire_readrate`, `prefire_ahead` | 35, 3, 2 | same as the plugin's settings |
| `hours`, `autoadvance` | 4, true | party length and auto-advance for `party`/`create` |
| `audio_lang`, `sub_langs`, `mode` | none, none, `auto` | defaults for `party`/`add` |

`--config PATH` (or `MULTIPLEXI_CONFIG`) reads only that file.

### 4. host a party

**from jellyfin:** dashboard → **Watch Party**. create a party, copy the join
link into the group chat, search the library and add things (episodes have a
"+ next" box for "this episode and the next N"). uploads start right away: the
current item, plus the next two ahead of time.

**from plain files:**
```sh
multiplexi party ep01.mkv ep02.mkv --audio-lang jpn --sub-lang eng
```
it prints the join link, then uploads; ctrl-c stops uploading but keeps the
party open (`multiplexi run PID` resumes, `multiplexi end PID` ends it,
`multiplexi list` shows parties with local state).

## development

| what | how |
| --- | --- |
| relay + app locally | `cd worker && npm run dev` (relay on :8787, dev key in `.dev.vars`), `cd web && npm run dev` |
| relay tests | `cd worker && npx vitest run` |
| web tests | `cd web && npx vitest run` |
| plugin tests | `cd plugin/Jellyfin.Plugin.WatchParty.Tests && dotnet test` |
| cli tests | `python3 -m pytest tools/` |
| nix packages + modules in a vm | `nix build .#checks.x86_64-linux.vm` (jellyfin loads the plugin, credential, cli config) |
| shared crypto vectors | `python3 tools/make_vectors.py --check` |
| encryption + hls.js check | `cd web && npm run spike` |
| two-tab sync check | `sh web/e2e/run.sh` (viewer app end to end) |
| plugin on a real jellyfin 12.2 | `sh plugin/e2e/run.sh` (also drives the host page) |

the build spec and every decision made along the way are in `CLAUDE.md`.
