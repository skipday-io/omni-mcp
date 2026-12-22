'use strict';
const fs = require('node:fs');
const path = require('node:path');

const B = __dirname;
const LOG = process.env.TMPDIR || '/tmp';

function readDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

const dotEnv = readDotEnv(path.join(B, '.env'));
// Preset ecosystem files may set MCP_NAME, HOST_ROLE, MCP_TUNNEL, MCP_TUNNEL_MODE.
// For connection/port settings, prefer .env so stale shell variables never override it.
const envOf = (key, fallback = '') => process.env[key] || dotEnv[key] || fallback;
const dotEnvFirst = (key, fallback = '') => dotEnv[key] || process.env[key] || fallback;

const mcpName = envOf('MCP_NAME', 'omni-mcp');
const hostRole = envOf('HOST_ROLE', '');
const port = dotEnvFirst('PORT', '8081');
const host = dotEnvFirst('HOST', '127.0.0.1');
const publicUrl = dotEnvFirst('PUBLIC_URL', `http://${host}:${port}`);
const tunnelMode = envOf('MCP_TUNNEL_MODE', '');
const tunnelFlag = envOf('MCP_TUNNEL', '');
const tunnelKey = dotEnvFirst('MCP_TUNNEL_KEY', path.join(B, 'key', 'mcp_tunnel'));

const common = {
  cwd: B,
  autorestart: true,
  exp_backoff_restart_delay: 1000,
  max_restarts: 0,
  min_uptime: '5s',
  kill_timeout: 3000,
  treekill: true,
  merge_logs: true,
  time: true,
};

const serverEnv = {
  MCP_NAME: mcpName,
  ...(hostRole ? { HOST_ROLE: hostRole } : {}),
  PORT: port,
  HOST: host,
  PUBLIC_URL: publicUrl,
  UV_USE_IO_URING: '0',
};

const apps = [
  {
    ...common,
    name: mcpName,
    script: path.join(B, 'src', 'server.ts'),
    interpreter: 'node',
    ...(process.features && process.features.typescript ? {} : { node_args: '--import tsx' }),
    env: serverEnv,
    out_file: path.join(LOG, `${mcpName}.log`),
    error_file: path.join(LOG, `${mcpName}.log`),
  },
];

// Automatically include persistent SSH reverse tunnel when enabled and key exists.
// On a public core VPS behind Nginx/Caddy (or direct HTTP mode), set MCP_TUNNEL=0 or MCP_TUNNEL_MODE=http.
const wantsTunnel =
  tunnelFlag !== '0' &&
  tunnelMode !== 'http' &&
  hostRole !== 'vps' &&
  Boolean(dotEnvFirst('MCP_VPS')) &&
  fs.existsSync(tunnelKey);

if (wantsTunnel) {
  const tunnelEnv = {
    PORT: port,
    PUBLIC_URL: publicUrl,
    MCP_VPS: dotEnvFirst('MCP_VPS'),
    ...(dotEnvFirst('MCP_VPS_PORT') ? { MCP_VPS_PORT: dotEnvFirst('MCP_VPS_PORT') } : {}),
    MCP_REMOTE_BIND: dotEnvFirst('MCP_REMOTE_BIND', `127.0.0.1:${port}`),
    MCP_LOCAL_TARGET: dotEnvFirst('MCP_LOCAL_TARGET', `127.0.0.1:${port}`),
    MCP_TUNNEL_KEY: tunnelKey,
  };
  apps.push({
    ...common,
    name: `${mcpName}-tunnel`,
    script: path.join(B, 'scripts', 'run-tunnel.sh'),
    interpreter: 'bash',
    env: tunnelEnv,
    out_file: path.join(LOG, `${mcpName}-tunnel.log`),
    error_file: path.join(LOG, `${mcpName}-tunnel.log`),
  });
}

module.exports = { apps };
