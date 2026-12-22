'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const SECRETS_DIR = path.join(ROOT_DIR, 'secrets');
const CONFIG_FILE = process.env.OMNI_CONFIG
  ? path.resolve(process.env.OMNI_CONFIG)
  : path.join(SECRETS_DIR, 'config.json');

function resolveKeyFile(keyFile) {
  const raw = keyFile || path.join(SECRETS_DIR, 'mcp_tunnel');
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
}

function loadConfig(opts = {}) {
  const allowMissing = Boolean(opts.allowMissing);
  if (!fs.existsSync(CONFIG_FILE)) {
    if (allowMissing) return null;
    throw new Error(`Missing ${CONFIG_FILE} — run 'pnpm configure' to configure this node.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${CONFIG_FILE}: ${err.message}`);
  }

  const host = String(parsed.host || '127.0.0.1');
  const port = Number(parsed.port || 8081);
  const name = String(parsed.name || 'omni-mcp');
  const role = String(parsed.role || '');
  const publicUrl = String(parsed.publicUrl || `http://${host}:${port}`).replace(/\/+$/, '');
  const t = parsed.tunnel && typeof parsed.tunnel === 'object' ? parsed.tunnel : {};
  const mode = String(t.mode || (t.enabled ? 'ssh' : 'http'));
  const enabled = Boolean(t.enabled && mode !== 'http' && role !== 'vps');
  const keyFile = resolveKeyFile(t.keyFile);

  return {
    name,
    role,
    host,
    port,
    publicUrl,
    tunnel: {
      enabled,
      mode,
      vps: String(t.vps || ''),
      vpsPort: Number(t.vpsPort || 22),
      remoteBind: String(t.remoteBind || `127.0.0.1:${port}`),
      localTarget: String(t.localTarget || `127.0.0.1:${port}`),
      keyFile,
    },
  };
}

function wantsTunnel(cfg) {
  return Boolean(
    cfg &&
      cfg.tunnel &&
      cfg.tunnel.enabled &&
      cfg.tunnel.mode !== 'http' &&
      cfg.role !== 'vps' &&
      cfg.tunnel.vps &&
      fs.existsSync(cfg.tunnel.keyFile),
  );
}

function shQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const allowMissing = args.includes('--allow-missing');
  const shMode = args.includes('--sh');

  if (shMode) {
    const cfg = loadConfig({ allowMissing });
    if (!cfg) {
      const defaults = {
        OMNI_NAME: 'omni-mcp',
        OMNI_ROLE: '',
        OMNI_HOST: '127.0.0.1',
        OMNI_PORT: '8081',
        OMNI_PUBLIC_URL: 'http://127.0.0.1:8081',
        OMNI_TUNNEL_ENABLED: '0',
        OMNI_TUNNEL_VPS: '',
        OMNI_TUNNEL_VPS_PORT: '22',
        OMNI_TUNNEL_REMOTE_BIND: '127.0.0.1:8081',
        OMNI_TUNNEL_LOCAL_TARGET: '127.0.0.1:8081',
        OMNI_TUNNEL_KEY: path.join(SECRETS_DIR, 'mcp_tunnel'),
      };
      for (const [k, v] of Object.entries(defaults)) {
        process.stdout.write(`export ${k}=${shQuote(v)}\n`);
      }
      process.exit(0);
    }

    const vars = {
      OMNI_NAME: cfg.name,
      OMNI_ROLE: cfg.role,
      OMNI_HOST: cfg.host,
      OMNI_PORT: String(cfg.port),
      OMNI_PUBLIC_URL: cfg.publicUrl,
      OMNI_TUNNEL_ENABLED: wantsTunnel(cfg) ? '1' : '0',
      OMNI_TUNNEL_VPS: cfg.tunnel.vps,
      OMNI_TUNNEL_VPS_PORT: String(cfg.tunnel.vpsPort),
      OMNI_TUNNEL_REMOTE_BIND: cfg.tunnel.remoteBind,
      OMNI_TUNNEL_LOCAL_TARGET: cfg.tunnel.localTarget,
      OMNI_TUNNEL_KEY: cfg.tunnel.keyFile,
    };
    for (const [k, v] of Object.entries(vars)) {
      process.stdout.write(`export ${k}=${shQuote(v)}\n`);
    }
  } else {
    const cfg = loadConfig({ allowMissing });
    process.stdout.write(JSON.stringify(cfg, null, 2) + '\n');
  }
}

module.exports = { ROOT_DIR, SECRETS_DIR, CONFIG_FILE, loadConfig, wantsTunnel };
