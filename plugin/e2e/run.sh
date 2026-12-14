#!/bin/sh
# Milestone 5 end to end: real Jellyfin 12.2 (nixpkgs) with the plugin
# installed, a TV and a movie library, and the relay under `wrangler dev`.
# Run inside `nix develop` from the repo root:  sh plugin/e2e/run.sh
set -eu
ROOT=$(pwd)
WORK=${WORK:-$(mktemp -d /tmp/wp-plugin-e2e.XXXXXX)}
RELAY_PORT=8789
JF_PORT=8096
echo "work dir: $WORK"
JELLYFIN=$(nix --extra-experimental-features 'nix-command flakes' build --inputs-from . nixpkgs#jellyfin --no-link --print-out-paths)

# --- media ------------------------------------------------------------------------
M="$WORK/media"
mkdir -p "$M/Shows/Show/Season 01" "$M/Shows/Show/Season 02" "$M/Movies/Movie A (2001)" "$M/Movies/Movie B (2002)"
awk 'BEGIN { for (i = 0; i < 10; i++) printf "%d\n00:00:%02d,000 --> 00:00:%02d,900\nhello %d\n\n", i + 1, i * 2, i * 2 + 1, i + 1 }' > "$WORK/subs.srt"
ep() { # file, first-audio-lang, second-audio-lang, [subs]
  [ -f "$1" ] && return 0
  if [ "${4:-}" = subs ]; then
    ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=size=320x180:rate=24 -f lavfi -i sine=frequency=440 -f lavfi -i sine=frequency=880 -i "$WORK/subs.srt" -t 20 \
      -map 0 -map 1 -map 2 -map 3 -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -c:a aac -c:s srt \
      -metadata:s:a:0 language="$2" -metadata:s:a:1 language="$3" -metadata:s:s:0 language=eng "$1"
  else
    ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=size=320x180:rate=24 -f lavfi -i sine=frequency=440 -f lavfi -i sine=frequency=880 -t 20 \
      -map 0 -map 1 -map 2 -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -c:a aac \
      -metadata:s:a:0 language="$2" -metadata:s:a:1 language="$3" "$1"
  fi
}
ep "$M/Shows/Show/Season 01/Show S01E01.mkv" eng jpn
ep "$M/Shows/Show/Season 01/Show S01E02.mkv" eng jpn subs
ep "$M/Shows/Show/Season 01/Show S01E03.mkv" jpn eng
ep "$M/Shows/Show/Season 02/Show S02E01.mkv" eng jpn
ep "$M/Shows/Show/Season 02/Show S02E02.mkv" jpn eng
ep "$M/Movies/Movie A (2001)/Movie A (2001).mkv" eng jpn
ep "$M/Movies/Movie B (2002)/Movie B (2002).mkv" eng jpn

# --- relay --------------------------------------------------------------------------
(cd worker && exec npx wrangler dev -c ../wrangler.jsonc --port $RELAY_PORT --ip 127.0.0.1 --var HOST_API_KEY:plugin-e2e-key \
  --persist-to "$WORK/wrangler-state" > "$WORK/wrangler.log" 2>&1) &
WRANGLER=$!

# --- jellyfin with the plugin ---------------------------------------------------------
(cd plugin/Jellyfin.Plugin.WatchParty && dotnet build -c Release -v q -nologo > "$WORK/build.log")
JF="$WORK/jf"
PLUGDIR="$JF/data/plugins/Watch Party_0.1.0.0"
mkdir -p "$PLUGDIR" "$JF/config" "$JF/cache" "$JF/log"
cp plugin/Jellyfin.Plugin.WatchParty/bin/Release/net10.0/Jellyfin.Plugin.WatchParty.dll "$PLUGDIR/"
"$JELLYFIN/bin/jellyfin" --datadir "$JF/data" --configdir "$JF/config" --cachedir "$JF/cache" --logdir "$JF/log" > "$WORK/jellyfin.log" 2>&1 &
JELLY=$!
cleanup() {
  kill "$JELLY" 2>/dev/null || true
  kill "$WRANGLER" 2>/dev/null || true
  pkill -P "$WRANGLER" 2>/dev/null || true
}
trap cleanup EXIT

for i in $(seq 1 90); do curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$RELAY_PORT/" && break; sleep 1; done
for i in $(seq 1 120); do curl -s --max-time 1 "http://127.0.0.1:$JF_PORT/System/Info/Public" | grep -q Version && break; sleep 1; done

python3 plugin/e2e/drive.py --jellyfin "http://127.0.0.1:$JF_PORT" --relay "http://127.0.0.1:$RELAY_PORT" \
  --api-key plugin-e2e-key --media "$M" --data "$JF/data"
node plugin/e2e/host-page.mjs "http://127.0.0.1:$JF_PORT" "http://127.0.0.1:$RELAY_PORT"
