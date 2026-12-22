#!/usr/bin/env bash
# Cleanly stop (or delete) Omni-MCP PM2 apps, kill any leftover server/tunnel processes,
# and guarantee the configured local port is completely freed.
set -euo pipefail

B="$(cd "$(dirname "$0")/.." && pwd)"
DELETE_MODE=0
if [ "${1:-}" = "--delete" ] || [ "${1:-}" = "-d" ]; then
  DELETE_MODE=1
fi

# Read .env as the source of truth without overriding non-empty keys.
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
    export "$k=$v"
  done < "$B/.env"
fi

APP_NAME="${MCP_NAME:-omni-mcp}"
TUNNEL_NAME="${APP_NAME}-tunnel"
NODE_PORT="${PORT:-8081}"
LOCAL_TARGET="${MCP_LOCAL_TARGET:-127.0.0.1:${NODE_PORT}}"
LOCAL_PORT="${LOCAL_TARGET##*:}"
KEY_FILE="${MCP_TUNNEL_KEY:-$B/key/mcp_tunnel}"

# Gather any ports PM2 currently has registered for this app before stopping/deleting.
PORTS_TO_FREE="$NODE_PORT"
if [ "$LOCAL_PORT" != "$NODE_PORT" ] && [ -n "$LOCAL_PORT" ]; then
  PORTS_TO_FREE="$PORTS_TO_FREE $LOCAL_PORT"
fi

if command -v pm2 >/dev/null 2>&1; then
  PM2_EXTRA_PORTS="$(APP_NAME="$APP_NAME" TUNNEL_NAME="$TUNNEL_NAME" pm2 jlist 2>/dev/null | node -e "
    const fs = require('node:fs');
    const names = new Set([process.env.APP_NAME, process.env.TUNNEL_NAME]);
    try {
      const list = JSON.parse(fs.readFileSync(0, 'utf8'));
      const ports = new Set();
      for (const a of list) {
        if (!names.has(a.name)) continue;
        const e = a.pm2_env || {};
        for (const p of [e.PORT, e.env?.PORT]) {
          if (p && /^\\d+$/.test(String(p))) ports.add(String(p));
        }
        const lt = e.MCP_LOCAL_TARGET || e.env?.MCP_LOCAL_TARGET || '';
        const m = String(lt).match(/:(\\d+)$/);
        if (m) ports.add(m[1]);
      }
      process.stdout.write([...ports].join(' '));
    } catch {}
  " 2>/dev/null || true)"
  for p in $PM2_EXTRA_PORTS; do
    case " $PORTS_TO_FREE " in
      *" $p "*) ;;
      *) PORTS_TO_FREE="$PORTS_TO_FREE $p" ;;
    esac
  done

  if [ "$DELETE_MODE" -eq 1 ]; then
    pm2 delete "$APP_NAME" "$TUNNEL_NAME" >/dev/null 2>&1 || true
    pm2 save >/dev/null 2>&1 || true
  else
    pm2 stop "$APP_NAME" "$TUNNEL_NAME" >/dev/null 2>&1 || true
  fi
fi

# Kill any stray node server.ts process from this repo directory.
pkill -TERM -f "$B/src/server.ts" 2>/dev/null || true
# Kill any stray SSH reverse tunnel started with this node's dedicated tunnel key.
if [ -n "$KEY_FILE" ]; then
  pkill -TERM -f "ssh .*-i ${KEY_FILE}" 2>/dev/null || true
fi
pkill -TERM -f "scripts/run-tunnel.sh" 2>/dev/null || true

sleep 0.5

pkill -KILL -f "$B/src/server.ts" 2>/dev/null || true
if [ -n "$KEY_FILE" ]; then
  pkill -KILL -f "ssh .*-i ${KEY_FILE}" 2>/dev/null || true
fi
pkill -KILL -f "scripts/run-tunnel.sh" 2>/dev/null || true

kill_port() {
  local pt="$1"
  local pids=""
  if [ "$(uname -s)" = "Darwin" ]; then
    pids="$(lsof -tiTCP:"$pt" -sTCP:LISTEN 2>/dev/null || true)"
    [ -n "$pids" ] && kill -TERM $pids 2>/dev/null || true
    sleep 0.4
    pids="$(lsof -tiTCP:"$pt" -sTCP:LISTEN 2>/dev/null || true)"
    [ -n "$pids" ] && kill -KILL $pids 2>/dev/null || true
  else
    pids="$(ss -tlnp 2>/dev/null | awk "/:${pt}[[:space:]]/ {print \$0}" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u || true)"
    if [ -n "$pids" ]; then
      kill -TERM $pids 2>/dev/null || true
      sleep 0.4
      pids="$(ss -tlnp 2>/dev/null | awk "/:${pt}[[:space:]]/ {print \$0}" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u || true)"
      [ -n "$pids" ] && kill -KILL $pids 2>/dev/null || true
    elif command -v fuser >/dev/null 2>&1; then
      fuser -k -TERM "${pt}/tcp" >/dev/null 2>&1 || true
      sleep 0.3
      fuser -k -KILL "${pt}/tcp" >/dev/null 2>&1 || true
    fi
  fi
}

STILL_BUSY=0
for pt in $PORTS_TO_FREE; do
  kill_port "$pt"
  if [ "$(uname -s)" = "Darwin" ]; then
    rem="$(lsof -tiTCP:"$pt" -sTCP:LISTEN 2>/dev/null || true)"
  else
    rem="$(ss -tln 2>/dev/null | awk "/:${pt}[[:space:]]/ {print \$4}" || true)"
  fi
  if [ -n "$rem" ]; then
    echo "omni-mcp stop: WARNING port $pt is still listening" >&2
    STILL_BUSY=1
  fi
done

if [ "$STILL_BUSY" -ne 0 ]; then
  exit 1
fi

if [ "$DELETE_MODE" -eq 1 ]; then
  echo "omni-mcp stopped & deleted (${APP_NAME}, ${TUNNEL_NAME}); freed port(s): ${PORTS_TO_FREE}"
else
  echo "omni-mcp stopped (${APP_NAME}, ${TUNNEL_NAME}); freed port(s): ${PORTS_TO_FREE}"
fi
