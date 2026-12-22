import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const SECRETS_DIR = path.join(ROOT_DIR, 'secrets');
export const CONFIG_FILE = process.env.OMNI_CONFIG
  ? path.resolve(process.env.OMNI_CONFIG)
  : path.join(SECRETS_DIR, 'config.json');
export const AUTH_FILE = path.join(SECRETS_DIR, 'auth.json');
export const STATE_FILE = path.join(SECRETS_DIR, 'state.json');
export const DEFAULT_TUNNEL_KEY = path.join(SECRETS_DIR, 'mcp_tunnel');

export type NodeRole = 'vps' | 'termux' | 'macos' | 'ubuntu';
export type TransportMode = 'ssh' | 'http';

export interface TunnelConfig {
  enabled: boolean;
  mode: TransportMode;
  vps: string;
  vpsPort: number;
  remoteBind: string;
  localTarget: string;
  keyFile: string;
}

export interface OmniConfig {
  name: string;
  role: NodeRole;
  host: string;
  port: number;
  publicUrl: string;
  authorizedKeysPath?: string;
  tunnel: TunnelConfig;
}

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  passwordHash: string;
  bearerToken: string;
  password?: string;
}

const VALID_ROLES = new Set<string>(['vps', 'termux', 'macos', 'ubuntu']);

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

function resolveKeyFile(keyFile?: string): string {
  const raw = keyFile?.trim() || DEFAULT_TUNNEL_KEY;
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
}

function normalizeStoredKeyFile(keyFile: string): string {
  const abs = path.isAbsolute(keyFile) ? keyFile : path.resolve(ROOT_DIR, keyFile);
  const rel = path.relative(ROOT_DIR, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  return abs;
}

function parseConfig(raw: Record<string, unknown>, source: string): OmniConfig {
  const name = String(raw.name || '').trim();
  if (!name) throw new Error(`${source}: missing required field "name"`);

  const roleRaw = String(raw.role || '').trim();
  const role: NodeRole = VALID_ROLES.has(roleRaw) ? (roleRaw as NodeRole) : 'ubuntu';

  const host = String(raw.host || '127.0.0.1').trim();
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${source}: "port" must be an integer between 1 and 65535`);
  }

  const publicUrl = String(raw.publicUrl || `http://${host}:${port}`)
    .trim()
    .replace(/\/+$/, '');
  if (!publicUrl) throw new Error(`${source}: missing required field "publicUrl"`);

  const t = (raw.tunnel && typeof raw.tunnel === 'object' ? raw.tunnel : {}) as Record<string, unknown>;
  const mode: TransportMode = t.mode === 'ssh' ? 'ssh' : 'http';
  const enabled = Boolean(t.enabled && mode === 'ssh' && role !== 'vps');
  const vpsPort = Number(t.vpsPort ?? 22);
  if (!Number.isInteger(vpsPort) || vpsPort < 1 || vpsPort > 65535) {
    throw new Error(`${source}: "tunnel.vpsPort" must be an integer between 1 and 65535`);
  }

  const authorizedKeysPath =
    typeof raw.authorizedKeysPath === 'string' && raw.authorizedKeysPath.trim()
      ? raw.authorizedKeysPath.trim()
      : undefined;

  return {
    name,
    role,
    host,
    port,
    publicUrl,
    ...(authorizedKeysPath ? { authorizedKeysPath } : {}),
    tunnel: {
      enabled,
      mode,
      vps: String(t.vps || '').trim(),
      vpsPort,
      remoteBind: String(t.remoteBind || `127.0.0.1:${port}`).trim(),
      localTarget: String(t.localTarget || `127.0.0.1:${port}`).trim(),
      keyFile: resolveKeyFile(typeof t.keyFile === 'string' ? t.keyFile : undefined),
    },
  };
}

export function readConfig(): OmniConfig {
  if (!fs.existsSync(CONFIG_FILE)) {
    throw new Error(`Cannot read ${CONFIG_FILE} (run \`pnpm configure\` to initialize)`);
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${CONFIG_FILE}: ${msg}`);
  }
  return parseConfig(raw, CONFIG_FILE);
}

export function readConfigOptional(): OmniConfig | null {
  try {
    return fs.existsSync(CONFIG_FILE) ? readConfig() : null;
  } catch {
    return null;
  }
}

export function writeConfig(cfg: OmniConfig): void {
  const toStore: OmniConfig = {
    ...cfg,
    publicUrl: cfg.publicUrl.replace(/\/+$/, ''),
    tunnel: {
      ...cfg.tunnel,
      enabled: Boolean(cfg.tunnel.enabled && cfg.tunnel.mode === 'ssh' && cfg.role !== 'vps'),
      keyFile: normalizeStoredKeyFile(cfg.tunnel.keyFile),
    },
  };
  writeJsonAtomic(CONFIG_FILE, toStore, 0o600);
}

export function readAuth(): AuthConfig {
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error(`Cannot read ${AUTH_FILE} (run \`pnpm configure\` to initialize)`);
  }
  let raw: Partial<AuthConfig>;
  try {
    raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) as Partial<AuthConfig>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${AUTH_FILE}: ${msg}`);
  }

  const clientId = String(raw.clientId || '');
  const clientSecret = String(raw.clientSecret || '');
  const passwordHash = String(raw.passwordHash || '');
  const password = raw.password ? String(raw.password) : undefined;
  const bearerToken = String(raw.bearerToken || '').trim();

  const hasValidPassword = passwordHash.startsWith('scrypt$') || (password?.length ?? 0) >= 16;
  if (!clientId || !hasValidPassword || clientSecret.length < 32) {
    throw new Error(
      `${AUTH_FILE} needs clientId, passwordHash (or 16+ char password), and clientSecret (32+ chars)`,
    );
  }
  if (bearerToken.length < 16) {
    throw new Error(`${AUTH_FILE} needs bearerToken (16+ chars)`);
  }

  return {
    clientId,
    clientSecret,
    passwordHash,
    bearerToken,
    ...(password ? { password } : {}),
  };
}

export function readAuthOptional(): AuthConfig | null {
  try {
    return fs.existsSync(AUTH_FILE) ? readAuth() : null;
  } catch {
    return null;
  }
}

export function writeAuth(auth: AuthConfig): void {
  writeJsonAtomic(AUTH_FILE, auth, 0o600);
}

// ---- Legacy migration (.env, token, secrets/shim.json, key/mcp_tunnel) ----

const LEGACY_ENV = path.join(ROOT_DIR, '.env');
const LEGACY_TOKEN = path.join(ROOT_DIR, 'token');
const LEGACY_SHIM = path.join(SECRETS_DIR, 'shim.json');
const LEGACY_KEY_DIR = path.join(ROOT_DIR, 'key');
const LEGACY_KEY = path.join(LEGACY_KEY_DIR, 'mcp_tunnel');
const LEGACY_KEY_PUB = path.join(LEGACY_KEY_DIR, 'mcp_tunnel.pub');

function parseDotEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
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

export function detectLegacyFiles(): boolean {
  return (
    fs.existsSync(LEGACY_ENV) ||
    fs.existsSync(LEGACY_TOKEN) ||
    fs.existsSync(LEGACY_SHIM) ||
    fs.existsSync(LEGACY_KEY)
  );
}

export function migrateLegacyFiles(): { migrated: boolean; config?: OmniConfig; removed: string[] } {
  if (!detectLegacyFiles()) return { migrated: false, removed: [] };

  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const removed: string[] = [];
  let wroteAnything = false;

  // 1. Move SSH tunnel key pair into secrets/
  let migratedKeyPath = DEFAULT_TUNNEL_KEY;
  if (fs.existsSync(LEGACY_KEY) && !fs.existsSync(DEFAULT_TUNNEL_KEY)) {
    fs.copyFileSync(LEGACY_KEY, DEFAULT_TUNNEL_KEY);
    fs.chmodSync(DEFAULT_TUNNEL_KEY, 0o600);
    wroteAnything = true;
  }
  if (fs.existsSync(LEGACY_KEY_PUB) && !fs.existsSync(`${DEFAULT_TUNNEL_KEY}.pub`)) {
    fs.copyFileSync(LEGACY_KEY_PUB, `${DEFAULT_TUNNEL_KEY}.pub`);
    fs.chmodSync(`${DEFAULT_TUNNEL_KEY}.pub`, 0o644);
    wroteAnything = true;
  }
  if (fs.existsSync(DEFAULT_TUNNEL_KEY)) {
    migratedKeyPath = DEFAULT_TUNNEL_KEY;
  }

  // 2. Build secrets/config.json from legacy .env
  let config: OmniConfig | undefined;
  if (fs.existsSync(CONFIG_FILE)) {
    config = readConfig();
  } else if (fs.existsSync(LEGACY_ENV)) {
    const env = parseDotEnv(LEGACY_ENV);
    const roleRaw = env.HOST_ROLE || 'ubuntu';
    const role: NodeRole = VALID_ROLES.has(roleRaw) ? (roleRaw as NodeRole) : 'ubuntu';
    const port = Number(env.PORT || 8081);
    const host = env.HOST || '127.0.0.1';
    const publicUrl = (env.PUBLIC_URL || `http://${host}:${port}`).replace(/\/+$/, '');
    const mode: TransportMode =
      role === 'vps' || env.MCP_TUNNEL === '0' || env.MCP_TUNNEL_MODE === 'http' ? 'http' : 'ssh';
    const vps = env.MCP_VPS || '';
    const vpsPort = Number(env.MCP_VPS_PORT || 22);
    const remoteBind = env.MCP_REMOTE_BIND || `127.0.0.1:${port}`;
    const localTarget = env.MCP_LOCAL_TARGET || `127.0.0.1:${port}`;

    let keyFile = migratedKeyPath;
    if (env.MCP_TUNNEL_KEY && path.resolve(env.MCP_TUNNEL_KEY) !== path.resolve(LEGACY_KEY)) {
      keyFile = env.MCP_TUNNEL_KEY;
    }

    config = {
      name: env.MCP_NAME || `omni-mcp-${role}`,
      role,
      host,
      port,
      publicUrl,
      tunnel: {
        enabled: mode === 'ssh' && Boolean(vps),
        mode,
        vps,
        vpsPort: Number.isInteger(vpsPort) && vpsPort > 0 ? vpsPort : 22,
        remoteBind,
        localTarget,
        keyFile,
      },
    };
    writeConfig(config);
    // Validate written config immediately before removing legacy files.
    config = readConfig();
    wroteAnything = true;
  }

  // 3. Build secrets/auth.json from legacy secrets/shim.json + token
  if (!fs.existsSync(AUTH_FILE) && fs.existsSync(LEGACY_SHIM) && fs.existsSync(LEGACY_TOKEN)) {
    const shim = JSON.parse(fs.readFileSync(LEGACY_SHIM, 'utf8')) as {
      client_id?: string;
      client_secret?: string;
      password_hash?: string;
      password?: string;
    };
    const bearerToken = fs.readFileSync(LEGACY_TOKEN, 'utf8').trim();
    const auth: AuthConfig = {
      clientId: String(shim.client_id || ''),
      clientSecret: String(shim.client_secret || ''),
      passwordHash: String(shim.password_hash || ''),
      bearerToken,
      ...(shim.password ? { password: String(shim.password) } : {}),
    };
    writeAuth(auth);
    // Validate written auth immediately before removing legacy files.
    readAuth();
    wroteAnything = true;
  }

  // 4. Delete legacy files only after new files exist and validate cleanly.
  if (fs.existsSync(CONFIG_FILE) && fs.existsSync(LEGACY_ENV)) {
    fs.rmSync(LEGACY_ENV, { force: true });
    removed.push('.env');
  }
  if (fs.existsSync(AUTH_FILE)) {
    if (fs.existsSync(LEGACY_SHIM)) {
      fs.rmSync(LEGACY_SHIM, { force: true });
      removed.push('secrets/shim.json');
    }
    if (fs.existsSync(LEGACY_TOKEN)) {
      fs.rmSync(LEGACY_TOKEN, { force: true });
      removed.push('token');
    }
  }
  if (fs.existsSync(DEFAULT_TUNNEL_KEY)) {
    if (fs.existsSync(LEGACY_KEY)) {
      fs.rmSync(LEGACY_KEY, { force: true });
      removed.push('key/mcp_tunnel');
    }
    if (fs.existsSync(LEGACY_KEY_PUB) && fs.existsSync(`${DEFAULT_TUNNEL_KEY}.pub`)) {
      fs.rmSync(LEGACY_KEY_PUB, { force: true });
      removed.push('key/mcp_tunnel.pub');
    }
    if (fs.existsSync(LEGACY_KEY_DIR) && fs.readdirSync(LEGACY_KEY_DIR).length === 0) {
      fs.rmdirSync(LEGACY_KEY_DIR);
      removed.push('key/');
    }
  }

  return { migrated: wroteAnything || removed.length > 0, config, removed };
}
