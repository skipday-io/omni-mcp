#!/usr/bin/env bash
# Persistent SSH reverse tunnel managed by PM2.
# Keeps `exec ssh` so the shell is replaced directly (1 PID, minimal RAM, clean signals).
set -euo pipefail

B="$(cd "$(dirname "$0")/.." && pwd)"
eval "$(node "$B/scripts/read-config.cjs" --sh)"

VPS="${OMNI_TUNNEL_VPS:-}"
VPS_PORT="${OMNI_TUNNEL_VPS_PORT:-22}"
REMOTE_BIND="${OMNI_TUNNEL_REMOTE_BIND:-127.0.0.1:${OMNI_PORT}}"
LOCAL_TARGET="${OMNI_TUNNEL_LOCAL_TARGET:-127.0.0.1:${OMNI_PORT}}"
KEY_FILE="${OMNI_TUNNEL_KEY:-$B/secrets/mcp_tunnel}"

if [ -z "$VPS" ]; then
  echo "omni-mcp-tunnel: tunnel.vps is not set (run 'pnpm configure' to configure)" >&2
  exit 1
fi

if [ ! -f "$KEY_FILE" ]; then
  echo "omni-mcp-tunnel: missing key $KEY_FILE (run 'pnpm configure' to configure)" >&2
  exit 1
fi

command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

echo "$(date +%T) omni-mcp-tunnel connecting $REMOTE_BIND -> $LOCAL_TARGET via $VPS (port $VPS_PORT)"
exec ssh -n -N \
  -p "$VPS_PORT" \
  -i "$KEY_FILE" \
  -o IdentitiesOnly=yes \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new \
  -o ExitOnForwardFailure=yes \
  -o TCPKeepAlive=yes \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=3 \
  -o ConnectTimeout=10 \
  -R "${REMOTE_BIND}:${LOCAL_TARGET}" \
  "$VPS"
