#!/usr/bin/env bash
# Watchdog / resurrection script for Termux, Ubuntu/Linux, and macOS.
# Safe to run from Termux:Boot, cron, systemd timer, launchd, or manually.
set -euo pipefail

B="$(cd "$(dirname "$0")/.." && pwd)"
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

if ! command -v pm2 >/dev/null 2>&1; then
  echo "watchdog: pm2 not found" >&2
  exit 1
fi

eval "$(node "$B/scripts/read-config.cjs" --sh)"

APP_NAME="${OMNI_NAME:-omni-mcp}"
TUNNEL_NAME="${APP_NAME}-tunnel"

count_online() {
  APP_NAME="$APP_NAME" TUNNEL_NAME="$TUNNEL_NAME" pm2 jlist 2>/dev/null | node -e "
    const fs = require('node:fs');
    const app = process.env.APP_NAME;
    const tun = process.env.TUNNEL_NAME;
    try {
      const list = JSON.parse(fs.readFileSync(0, 'utf8'));
      const ok = list.filter(a => (a.name === app || a.name === tun) && a.pm2_env?.status === 'online');
      process.stdout.write(String(ok.length));
    } catch { process.stdout.write('0'); }
  "
}

EXPECTED=1
if [ "${OMNI_TUNNEL_ENABLED:-0}" = "1" ]; then
  EXPECTED=2
fi

if [ "$(count_online)" -lt "$EXPECTED" ]; then
  pm2 resurrect >/dev/null 2>&1 || true
  sleep 2
  if [ "$(count_online)" -lt "$EXPECTED" ]; then
    pm2 startOrReload "$B/ecosystem.config.cjs" --update-env >/dev/null 2>&1
    pm2 save >/dev/null 2>&1 || true
  fi
fi
