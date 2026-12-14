#!/bin/sh
# Milestone 4 end to end: builds the web app, serves it with the relay from
# `wrangler dev`, hosts a party with tools/multiplexi.py, and drives two viewers
# in headless Chrome (app.mjs). Run inside `nix develop` from the repo root:
#   sh web/e2e/run.sh
set -eu
ROOT=$(pwd)
WORK=${WORK:-$(mktemp -d /tmp/wp-app-e2e.XXXXXX)}
PORT=8788
echo "work dir: $WORK"
mkdir -p "$WORK/media/Show" "$WORK/media/Movies"

# Media: an episode with English subtitles, a plain episode, and a long movie
# whose prefire upload (readrate 3) is still running when the test reaches it.
awk 'BEGIN { for (i = 0; i < 20; i++) printf "%d\n00:00:%02d,000 --> 00:00:%02d,900\nline %d\n\n", i + 1, i * 2, i * 2 + 1, i + 1 }' > "$WORK/subs.srt"
ff() { ffmpeg -hide_banner -loglevel error -y "$@"; }
[ -f "$WORK/media/Show/Show.S01E03.mkv" ] || ff -f lavfi -i testsrc2=size=640x360:rate=24 -f lavfi -i sine=frequency=440 -i "$WORK/subs.srt" -t 40 \
  -map 0 -map 1 -map 2 -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -c:a aac -c:s srt -metadata:s:s:0 language=eng "$WORK/media/Show/Show.S01E03.mkv"
[ -f "$WORK/media/Show/Show.S01E04.mkv" ] || ff -f lavfi -i testsrc=size=640x360:rate=24 -f lavfi -i sine=frequency=660 -t 30 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -c:a aac "$WORK/media/Show/Show.S01E04.mkv"
[ -f "$WORK/media/Movies/Long Movie.mkv" ] || ff -f lavfi -i testsrc2=size=640x360:rate=24 -f lavfi -i sine=frequency=220 -t 400 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 48 -c:a aac "$WORK/media/Movies/Long Movie.mkv"

(cd web && npx vite build --logLevel warn)
printf 'e2e-host-key\n' > "$WORK/apikey"
(cd worker && exec npx wrangler dev -c ../wrangler.jsonc --port $PORT --ip 127.0.0.1 --var HOST_API_KEY:e2e-host-key \
  --persist-to "$WORK/wrangler-state" > "$WORK/wrangler.log" 2>&1) &
WRANGLER=$!
cleanup() { kill "$WRANGLER" 2>/dev/null || true; pkill -P "$WRANGLER" 2>/dev/null || true; [ -n "${RUN:-}" ] && kill "$RUN" 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 60); do curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/" && break; sleep 1; done

export XDG_STATE_HOME="$WORK/state" XDG_CONFIG_HOME="$WORK/config" XDG_CONFIG_DIRS="$WORK/config" MULTIPLEXI_RELAY_URL="http://127.0.0.1:$PORT"
H="python3 tools/multiplexi.py --api-key-file $WORK/apikey"
LINK=$($H create --hours 1)
PID=$(echo "$LINK" | sed 's|.*/p/||; s|#.*||')
$H add "$PID" "$WORK/media/Show/Show.S01E03.mkv" "$WORK/media/Show/Show.S01E04.mkv" --sub-lang eng --group "Show, S1" > /dev/null
$H add "$PID" "$WORK/media/Movies/Long Movie.mkv" > /dev/null
$H run "$PID" > "$WORK/run.log" 2>&1 &
RUN=$!
# Let the first item finish before viewers arrive.
for i in $(seq 1 60); do $H status "$PID" | grep -q "S01E03.*complete" && break; sleep 1; done

node web/e2e/app.mjs "$LINK" "$WORK/apikey"
