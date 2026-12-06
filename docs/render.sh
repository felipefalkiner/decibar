#!/usr/bin/env sh
# Regenerates the README screenshots in docs/images with headless Chrome.
# Needs Node (for a local static server) and Chrome.
# Usage: sh docs/render.sh   (set CHROME=/path/to/chrome if it is elsewhere)
set -e

DIR=$(cd "$(dirname "$0")" && pwd)
OUT="$DIR/images"
CHROME=${CHROME:-"/c/Program Files/Google/Chrome/Application/chrome.exe"}
PORT=${PORT:-8737}
PROFILE=$(mktemp -d)
mkdir -p "$OUT"

node "$DIR/serve.cjs" "$PORT" >/dev/null &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$PROFILE"' EXIT
sleep 1

render() { # size  output  page
  "$CHROME" --headless=new --user-data-dir="$PROFILE" --disable-gpu --hide-scrollbars \
    --force-device-scale-factor=1 --autoplay-policy=no-user-gesture-required \
    --window-size="$1" --virtual-time-budget=6000 \
    --screenshot="$OUT/$2" "http://127.0.0.1:$PORT/docs/$3" >/dev/null 2>&1
  echo "  $2"
}

render 1280,800 meters.png "demo.html"
render 1280,880 report.png "frame.html?page=report.html&stub=report-stub.js"
