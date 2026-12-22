#!/usr/bin/env bash
# Cleanly stop (or delete) Omni-MCP PM2 apps, kill any leftover server/tunnel processes,
# and guarantee configured & previously-bound local ports are completely freed.
set -euo pipefail

B="$(cd "$(dirname "$0")/.." && pwd)"
DELETE_MODE=0
EXTRA_APPS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --delete|-d) DELETE_MODE=1; shift ;;
    --extra-app)
      [ $# -ge 2 ] && EXTRA_APPS+=("$2")
      shift 2
      ;;
    *) shift ;;
  esac
done

eval "$(node "$B/scripts/read-config.cjs" --sh --allow-missing)"

APP_NAME="${OMNI_NAME:-omni-mcp}"
TUNNEL_NAME="${APP_NAME}-tunnel"
NODE_PORT="${OMNI_PORT:-8081}"
LOCAL_TARGET="${OMNI_TUNNEL_LOCAL_TARGET:-127.0.0.1:${NODE_PORT}}"
LOCAL_PORT="${LOCAL_TARGET##*:}"
KEY_FILE="${OMNI_TUNNEL_KEY:-$B/secrets/mcp_tunnel}"
LEGACY_KEY_FILE="$B/key/mcp_tunnel"

APPS=("$APP_NAME" "$TUNNEL_NAME")
for extra in "${EXTRA_APPS[@]}"; do
  [ -n "$extra" ] && APPS+=("$extra")
done

PORTS_TO_FREE="$NODE_PORT"
add_port() {
  local p="${1:-}"
  [[ "$p" =~ ^[0-9]+$ ]] || return 0
  case " $PORTS_TO_FREE " in
    *" $p "*) ;;
    *) PORTS_TO_FREE="$PORTS_TO_FREE $p" ;;
  esac
}
add_port "$LOCAL_PORT"

if command -v pm2 >/dev/null 2>&1; then
  # Collect ports currently bound by running PM2 app PIDs before stopping (handles port changes).
  APP_NAMES_JOINED="$(IFS=,; echo "${APPS[*]}")"
  PM2_INFO="$(APP_NAMES="$APP_NAMES_JOINED" pm2 jlist 2>/dev/null | node -e "
    const fs = require('node:fs');
    const names = new Set((process.env.APP_NAMES || '').split(',').filter(Boolean));
    try {
      const list = JSON.parse(fs.readFileSync(0, 'utf8'));
      const pids = new Set();
      const ports = new Set();
      for (const a of list) {
        if (!names.has(a.name)) continue;
        if (a.pid > 0) pids.add(String(a.pid));
        const e = a.pm2_env || {};
        for (const p of [e.PORT, e.env?.PORT]) {
          if (p && /^\d+$/.test(String(p))) ports.add(String(p));
        }
        const lt = e.MCP_LOCAL_TARGET || e.env?.MCP_LOCAL_TARGET || '';
        const m = String(lt).match(/:(\d+)$/);
        if (m) ports.add(m[1]);
      }
      console.log([...pids].join(','));
      console.log([...ports].join(' '));
    } catch { console.log(''); console.log(''); }
  " 2>/dev/null || true)"
  PM2_PIDS="$(printf '%s\n' "$PM2_INFO" | sed -n '1p')"
  PM2_ENV_PORTS="$(printf '%s\n' "$PM2_INFO" | sed -n '2p')"

  for p in $PM2_ENV_PORTS; do add_port "$p"; done

  if [ -n "$PM2_PIDS" ]; then
    if [ "$(uname -s)" = "Darwin" ]; then
      for pid in ${PM2_PIDS//,/ }; do
        for p in $(lsof -Pan -p "$pid" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | sort -u); do
          add_port "$p"
        done
      done
    else
      for pid in ${PM2_PIDS//,/ }; do
        for p in $(ss -tlnp 2>/dev/null | grep "pid=${pid}," | awk '{print $4}' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | sort -u); do
          add_port "$p"
        done
      done
    fi
  fi

  for app in "${APPS[@]}"; do
    if [ "$DELETE_MODE" -eq 1 ]; then
      pm2 delete "$app" >/dev/null 2>&1 || true
    else
      pm2 stop "$app" >/dev/null 2>&1 || true
    fi
  done
  if [ "$DELETE_MODE" -eq 1 ]; then
    pm2 save >/dev/null 2>&1 || true
  fi
fi

# Kill any stray server.ts or SSH reverse tunnel started from this repo.
kill_strays() {
  local sig="$1"
  pkill -"$sig" -f "$B/src/server.ts" 2>/dev/null || true
  pkill -"$sig" -f "scripts/run-tunnel.sh" 2>/dev/null || true
  [ -n "$KEY_FILE" ] && pkill -"$sig" -f "ssh .*-i ${KEY_FILE}" 2>/dev/null || true
  pkill -"$sig" -f "ssh .*-i ${LEGACY_KEY_FILE}" 2>/dev/null || true
}

kill_strays TERM
sleep 0.5
kill_strays KILL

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

[ "$STILL_BUSY" -ne 0 ] && exit 1

if [ "$DELETE_MODE" -eq 1 ]; then
  echo "omni-mcp stopped & deleted (${APPS[*]}); freed port(s): ${PORTS_TO_FREE}"
else
  echo "omni-mcp stopped (${APPS[*]}); freed port(s): ${PORTS_TO_FREE}"
fi
