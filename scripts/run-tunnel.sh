#!/usr/bin/env bash
# Persistent SSH reverse tunnel managed by PM2.
# PM2 handles unlimited exponential-backoff restarts; ssh exits cleanly on dead sockets.
set -euo pipefail

B="$(cd "$(dirname "$0")/.." && pwd)"

# Load .env defaults without overriding environment variables passed by PM2.
if [ -f "$B/.env" ]; then
  while IFS='=' read -r k v; do
    k="$(printf '%s' "${k:-}" | tr -d '[:space:]')"
    [ -z "$k" ] && continue
    case "$k" in \#*) continue ;; esac
    v="${v%$'\r'}"
    v="${v#\"}"
    v="${v%\"}"
    v="${v#\'}"
    v="${v%\'}"
    if [ -z "${!k+x}" ]; then
      export "$k=$v"
    fi
  done < "$B/.env"
fi

VPS="${MCP_VPS:-}"
VPS_PORT="${MCP_VPS_PORT:-22}"
REMOTE_BIND="${MCP_REMOTE_BIND:-127.0.0.1:18081}"
LOCAL_TARGET="${MCP_LOCAL_TARGET:-127.0.0.1:${PORT:-18081}}"
KEY_FILE="${MCP_TUNNEL_KEY:-$B/key/mcp_tunnel}"

if [ -z "$VPS" ]; then
  echo "omni-mcp-tunnel: MCP_VPS is not set (run 'pnpm setup' or set MCP_VPS=user@your-vps-ip in .env)" >&2
  exit 1
fi

if [ ! -f "$KEY_FILE" ]; then
  echo "omni-mcp-tunnel: missing key $KEY_FILE (run 'pnpm setup' to configure)" >&2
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
