'use strict';
const path = require('node:path');
const { ROOT_DIR, loadConfig, wantsTunnel } = require('./scripts/read-config.cjs');

const LOG = process.env.TMPDIR || '/tmp';
const cfg = loadConfig();

const common = {
  cwd: ROOT_DIR,
  autorestart: true,
  exp_backoff_restart_delay: 1000,
  max_restarts: 0,
  min_uptime: '5s',
  kill_timeout: 3000,
  treekill: true,
  merge_logs: true,
  time: true,
};

// Server and tunnel read secrets/config.json directly on startup so PM2 never caches stale values.
const apps = [
  {
    ...common,
    name: cfg.name,
    script: path.join(ROOT_DIR, 'src', 'server.ts'),
    interpreter: 'node',
    ...(process.features && process.features.typescript ? {} : { node_args: '--import tsx' }),
    env: { UV_USE_IO_URING: '0' },
    out_file: path.join(LOG, `${cfg.name}.log`),
    error_file: path.join(LOG, `${cfg.name}.log`),
  },
];

if (wantsTunnel(cfg)) {
  apps.push({
    ...common,
    name: `${cfg.name}-tunnel`,
    script: path.join(ROOT_DIR, 'scripts', 'run-tunnel.sh'),
    interpreter: 'bash',
    env: {},
    out_file: path.join(LOG, `${cfg.name}-tunnel.log`),
    error_file: path.join(LOG, `${cfg.name}-tunnel.log`),
  });
}

module.exports = { apps };
