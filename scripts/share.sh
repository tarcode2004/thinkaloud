#!/usr/bin/env bash
# Make ThinkAloud reachable from anywhere (HTTPS, needed for microphone access)
# using two Cloudflare quick tunnels: one for the platform, one for the app host.
# Usage: npm run share
set -euo pipefail
cd "$(dirname "$0")/.."
command -v cloudflared >/dev/null || { echo "cloudflared is required: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"; exit 1; }
# Only the two ports are needed here. The server reads the rest of .env itself (--env-file), so the
# file is never sourced as shell code and its secrets never enter this script's environment.
dotenv() { [ -f .env ] && sed -nE "s/^$1=[\"']?([0-9]+)[\"']?[[:space:]]*\$/\\1/p" .env | tail -n 1 || true; }
PORT=${PORT:-$(dotenv PORT)}; PORT=${PORT:-4000}
APP_HOST_PORT=${APP_HOST_PORT:-$(dotenv APP_HOST_PORT)}; APP_HOST_PORT=${APP_HOST_PORT:-4001}
LOGDIR=$(mktemp -d)

# Tunnels are started from this shell (not inside $(...)) so their PIDs are known and they are
# stopped however the script ends: Ctrl-C, a failed build, a tunnel that never comes up, a server crash.
PIDS=()
cleanup() { [ "${#PIDS[@]}" -eq 0 ] || kill "${PIDS[@]}" 2>/dev/null || true; }
trap cleanup EXIT
start_tunnel() { # $1 port, $2 log
  cloudflared tunnel --no-autoupdate --url "http://localhost:$1" >"$2" 2>&1 &
  PIDS+=("$!")
}
tunnel_url() { # $1 log
  local url
  for _ in $(seq 1 60); do
    url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$1" | head -n 1 || true)
    [ -n "$url" ] && { echo "$url"; return 0; }
    sleep 1
  done
  echo "tunnel failed, see $1" >&2
  return 1
}

echo "Building web + probe…"; npm run build >/dev/null
start_tunnel "$PORT" "$LOGDIR/pub.log"
start_tunnel "$APP_HOST_PORT" "$LOGDIR/apps.log"
PUB=$(tunnel_url "$LOGDIR/pub.log")
APPS=$(tunnel_url "$LOGDIR/apps.log")

echo
echo "  Platform:  $PUB"
echo "  App host:  $APPS"
echo "  Share study links from the Recruit tab — they now use the public URL."
echo
# Quick tunnels have no wildcard DNS, so the app host uses path routing.
PORT="$PORT" APP_HOST_PORT="$APP_HOST_PORT" PUBLIC_URL="$PUB" APP_HOST_URL="$APPS" APP_HOST_ROUTING=path NODE_ENV=production \
  npx tsx --env-file-if-exists=.env server/src/index.ts
