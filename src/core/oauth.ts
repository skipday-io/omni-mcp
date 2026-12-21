import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { ROOT_DIR } from './env.ts';

interface ShimConfig {
  client_id: string;
  password?: string;
  password_hash?: string;
  client_secret: string;
}

interface DynamicClient {
  static?: false;
  redirect_uris: string[];
  method: 'none' | 'client_secret_post' | 'client_secret_basic';
  secret_hash: string | null;
  name: string;
}

interface StaticClient {
  static: true;
  method: 'client_secret_post';
  name: string;
}

type OAuthClient = DynamicClient | StaticClient;

interface TokenRecord {
  client_id: string;
  exp: number;
}

interface AuthCodeRecord {
  client_id: string;
  redirect_uri: string;
  challenge: string;
  exp: number;
}

interface ShimState {
  clients: Record<string, DynamicClient>;
  access: Record<string, TokenRecord>;
  refresh: Record<string, TokenRecord>;
}

export interface OAuthGatewayMeta {
  serviceName?: string;
  hostRole?: string;
}

const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const CODE_TTL = 120;
const CSRF_TTL = 900;
const MAX_CLIENTS = 50;
const MAX_ATTEMPTS = 5;
const MAX_REGISTRATIONS_PER_WINDOW = 20;

const sha = (s: string): string => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n: number): string => crypto.randomBytes(n).toString('base64url');
const esc = (s: string): string =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function safeEq(a: string, b: string): boolean {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a)).digest(),
    crypto.createHash('sha256').update(String(b)).digest(),
  );
}

/** Hash an MCP password with scrypt (`scrypt$<saltHex>$<derivedHex>`). */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(candidate: string, cfg: ShimConfig): boolean {
  if (cfg.password_hash && cfg.password_hash.startsWith('scrypt$')) {
    const parts = cfg.password_hash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, storedHex] = parts;
    const derived = crypto.scryptSync(candidate, salt, 64);
    const stored = Buffer.from(storedHex, 'hex');
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  }
  if (cfg.password) {
    return safeEq(candidate, cfg.password);
  }
  return false;
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  obj: unknown,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    ...extra,
  });
  res.end(JSON.stringify(obj));
}

function sendHtml(res: http.ServerResponse, status: number, body: string, nonce?: string): void {
  const csp = nonce
    ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; frame-ancestors 'none'; base-uri 'none'`
    : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'";
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': csp,
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage, limit = 16384): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function validRedirect(u: string): boolean {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && (x.hostname === 'localhost' || x.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

const SHARED_STYLES = `
:root {
  --bg: #f4f4f2;
  --surface: #ffffff;
  --surface-muted: #f8f8f6;
  --border: #e2e2de;
  --border-strong: #c8c8c2;
  --text: #161616;
  --text-muted: #5c5c58;
  --accent: #18181b;
  --accent-hover: #2d2d32;
  --accent-fg: #ffffff;
  --ring: rgba(24, 24, 27, 0.16);
  --badge-bg: #eeeeea;
  --badge-fg: #343430;
  --danger-bg: #fef2f2;
  --danger-border: #fecaca;
  --danger-fg: #991b1b;
  --ok-dot: #16a34a;
  --shadow: 0 1px 2px rgba(0,0,0,0.04), 0 12px 32px -12px rgba(0,0,0,0.08);
  --radius: 16px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0c0c0e;
    --surface: #151518;
    --surface-muted: #1c1c21;
    --border: #27272d;
    --border-strong: #3a3a44;
    --text: #f4f4f5;
    --text-muted: #a1a1aa;
    --accent: #f4f4f5;
    --accent-hover: #e4e4e7;
    --accent-fg: #0c0c0e;
    --ring: rgba(244, 244, 245, 0.18);
    --badge-bg: #222228;
    --badge-fg: #d4d4d8;
    --danger-bg: rgba(153, 27, 27, 0.22);
    --danger-border: rgba(248, 113, 113, 0.35);
    --danger-fg: #fca5a5;
    --ok-dot: #22c55e;
    --shadow: 0 1px 2px rgba(0,0,0,0.35), 0 18px 40px -16px rgba(0,0,0,0.65);
  }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
body {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding:
    max(20px, env(safe-area-inset-top))
    max(16px, env(safe-area-inset-right))
    max(24px, env(safe-area-inset-bottom))
    max(16px, env(safe-area-inset-left));
}
.shell {
  width: 100%;
  max-width: 412px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 28px 24px 24px;
}
@media (max-width: 420px) {
  .card { padding: 24px 20px 20px; border-radius: 14px; }
}
.header {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 20px;
}
.mark {
  flex: 0 0 42px;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  background: var(--surface-muted);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--text);
}
.mark.error {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  color: var(--danger-fg);
}
.title-group { min-width: 0; }
h1 {
  margin: 0;
  font-size: 19px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.subtitle {
  margin: 3px 0 0;
  font-size: 13px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meta-box {
  background: var(--surface-muted);
  border: 1px solid var(--border);
  border-radius: 11px;
  padding: 12px 14px;
  margin-bottom: 18px;
  display: grid;
  gap: 8px;
}
.meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}
.meta-label { color: var(--text-muted); flex-shrink: 0; }
.meta-value {
  font-weight: 500;
  color: var(--text);
  text-align: right;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--badge-bg);
  color: var(--badge-fg);
  font-size: 12px;
  font-weight: 500;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--ok-dot);
}
.alert {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 13px;
  border-radius: 10px;
  background: var(--danger-bg);
  border: 1px solid var(--danger-border);
  color: var(--danger-fg);
  font-size: 13.5px;
  line-height: 1.4;
  margin-bottom: 16px;
}
.alert svg { flex-shrink: 0; margin-top: 1px; }
label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  margin-bottom: 7px;
}
.input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
input[type="password"],
input[type="text"] {
  width: 100%;
  min-height: 48px;
  padding: 12px 48px 12px 14px;
  border: 1px solid var(--border-strong);
  border-radius: 11px;
  background: var(--surface);
  color: var(--text);
  font-size: 16px;
  line-height: 1.3;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
  -webkit-appearance: none;
  appearance: none;
}
input:focus {
  border-color: var(--text);
  box-shadow: 0 0 0 3px var(--ring);
}
.toggle-btn {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  width: 40px;
  height: 40px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
  cursor: pointer;
  padding: 0;
  touch-action: manipulation;
}
.toggle-btn:hover { color: var(--text); background: var(--surface-muted); }
.toggle-btn:focus-visible { outline: 2px solid var(--text); outline-offset: -2px; }
.submit-btn {
  margin-top: 16px;
  width: 100%;
  min-height: 48px;
  border: 0;
  border-radius: 11px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  cursor: pointer;
  transition: background 0.15s ease, transform 0.08s ease, opacity 0.15s ease;
  touch-action: manipulation;
}
.submit-btn:hover { background: var(--accent-hover); }
.submit-btn:active { transform: scale(0.99); }
.submit-btn:disabled { opacity: 0.65; cursor: progress; }
.submit-btn:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
.footer {
  margin-top: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px;
  font-size: 12px;
  color: var(--text-muted);
}
.footer-host {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.err-body {
  margin: 0;
  font-size: 14.5px;
  line-height: 1.5;
  color: var(--text-muted);
}
.err-code {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  justify-content: space-between;
}
`;

export interface OAuthGateway {
  bearerOk(req: http.IncomingMessage): boolean;
  handleOAuthRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean>;
  unauthorizedHeader(): Record<string, string>;
  flush(): void;
}

export function createOAuthGateway(publicUrl: string, meta: OAuthGatewayMeta = {}): OAuthGateway {
  const cleanPublicUrl = publicUrl.replace(/[/]+$/, '');
  const serviceName = meta.serviceName || 'Omni-MCP';
  const hostRole = meta.hostRole || '';
  let publicHost = cleanPublicUrl;
  try {
    publicHost = new URL(cleanPublicUrl).host;
  } catch {
    /* keep raw string */
  }

  const cfgFile = path.join(ROOT_DIR, 'secrets', 'shim.json');
  const stateFile = path.join(ROOT_DIR, 'secrets', 'state.json');
  const tokenFile = path.join(ROOT_DIR, 'token');

  let cfg: ShimConfig;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as ShimConfig;
  } catch {
    throw new Error('Cannot read secrets/shim.json (run `pnpm setup` to initialize)');
  }
  const hasValidPassword =
    Boolean(cfg.password_hash && cfg.password_hash.startsWith('scrypt$')) ||
    String(cfg.password || '').length >= 16;
  if (!cfg.client_id || !hasValidPassword || String(cfg.client_secret || '').length < 32) {
    throw new Error('secrets/shim.json needs client_id, password_hash (or 16+ char password), and client_secret (32+ chars)');
  }

  let staticToken = '';
  try {
    staticToken = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    throw new Error('Cannot read token file (run `pnpm setup` to initialize)');
  }
  if (staticToken.length < 16) throw new Error('token file too short');

  let state: ShimState = { clients: {}, access: {}, refresh: {} };
  try {
    state = { ...state, ...(JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Partial<ShimState>) };
  } catch {
    /* first run */
  }

  const codes: Record<string, AuthCodeRecord> = {};
  const fails: number[] = [];
  const regTimestamps: number[] = [];
  const csrfSecret = crypto.randomBytes(32);

  function signCsrf(clientId: string, codeChallenge: string, exp: number): string {
    return crypto
      .createHmac('sha256', csrfSecret)
      .update(`${clientId}|${codeChallenge}|${exp}`)
      .digest('base64url');
  }

  function verifyCsrf(p: Record<string, string>): boolean {
    const exp = Number(p.csrf_exp || 0);
    if (!Number.isFinite(exp) || exp < Date.now()) return false;
    const expected = signCsrf(p.client_id || '', p.code_challenge || '', exp);
    return Boolean(p.csrf) && safeEq(p.csrf, expected);
  }

  function save(): void {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }

  function prune(): void {
    const now = Date.now();
    for (const k of Object.keys(state.access)) if (state.access[k].exp < now) delete state.access[k];
    for (const k of Object.keys(state.refresh)) if (state.refresh[k].exp < now) delete state.refresh[k];
    for (const k of Object.keys(codes)) if (codes[k].exp < now) delete codes[k];
  }

  setInterval(() => {
    prune();
    save();
  }, 600_000).unref();

  function getClient(id: string | null | undefined): OAuthClient | null {
    if (!id) return null;
    if (id === cfg.client_id) return { static: true, method: 'client_secret_post', name: 'Pre-registered client' };
    return state.clients[id] || null;
  }

  function redirectOk(c: OAuthClient, uri: string): boolean {
    if (!validRedirect(uri)) return false;
    if (c.static) return true;
    return c.redirect_uris.includes(uri);
  }

  function clientAuth(req: http.IncomingMessage, form: URLSearchParams): { id: string; c: OAuthClient } | null {
    let id = form.get('client_id');
    let secret = form.get('client_secret');
    const h = req.headers.authorization || '';
    if (h.startsWith('Basic ')) {
      const raw = Buffer.from(h.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i > 0) {
        id = decodeURIComponent(raw.slice(0, i));
        secret = decodeURIComponent(raw.slice(i + 1));
      }
    }
    const c = getClient(id);
    if (!c || !id) return null;
    if (c.static) return secret && safeEq(secret, cfg.client_secret) ? { id, c } : null;
    if (c.method === 'none') return { id, c };
    return secret && c.secret_hash && safeEq(sha(secret), c.secret_hash) ? { id, c } : null;
  }

  function bearerOk(req: http.IncomingMessage): boolean {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) return false;
    const tok = h.slice(7).trim();
    if (!tok) return false;
    if (safeEq(tok, staticToken)) return true;
    const rec = state.access[sha(tok)];
    return !!rec && rec.exp > Date.now();
  }

  const protectedMeta = {
    resource: cleanPublicUrl + '/mcp',
    authorization_servers: [cleanPublicUrl],
    bearer_methods_supported: ['header'],
  };

  const asMeta = {
    issuer: cleanPublicUrl,
    authorization_endpoint: cleanPublicUrl + '/authorize',
    token_endpoint: cleanPublicUrl + '/token',
    registration_endpoint: cleanPublicUrl + '/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    scopes_supported: ['mcp'],
  };

  async function handleRegister(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const now = Date.now();
    while (regTimestamps.length && regTimestamps[0] < now - 600_000) regTimestamps.shift();
    if (regTimestamps.length >= MAX_REGISTRATIONS_PER_WINDOW) {
      return sendJson(res, 429, { error: 'too_many_requests' });
    }
    regTimestamps.push(now);

    let b: Record<string, unknown>;
    try {
      b = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch {
      return sendJson(res, 400, { error: 'invalid_client_metadata' });
    }
    const uris = Array.isArray(b.redirect_uris) ? (b.redirect_uris as string[]) : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) {
      return sendJson(res, 400, { error: 'invalid_redirect_uri' });
    }
    const method = String(b.token_endpoint_auth_method || 'client_secret_post');
    if (method !== 'none' && method !== 'client_secret_post' && method !== 'client_secret_basic') {
      return sendJson(res, 400, { error: 'invalid_client_metadata' });
    }
    const id = 'c_' + rand(18);
    const secret = method === 'none' ? null : rand(32);
    const keys = Object.keys(state.clients);
    if (keys.length >= MAX_CLIENTS) delete state.clients[keys[0]];
    state.clients[id] = {
      redirect_uris: uris,
      method,
      secret_hash: secret ? sha(secret) : null,
      name: String(b.client_name || 'MCP client').slice(0, 80),
    };
    save();
    console.log('oauth: register client=' + id + ' method=' + method);
    const out: Record<string, unknown> = {
      client_id: id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
      client_name: state.clients[id].name,
    };
    if (secret) {
      out.client_secret = secret;
      out.client_secret_expires_at = 0;
    }
    return sendJson(res, 201, out);
  }

  function checkAuthParams(p: Record<string, string>, strict: boolean): { c?: OAuthClient; err?: string } {
    const c = getClient(p.client_id);
    if (!c) return { err: 'Unknown OAuth client.' };
    if (!redirectOk(c, p.redirect_uri || '')) return { err: 'Redirect URI is not allowed for this client.' };
    if (strict && (p.response_type || '') !== 'code') return { err: 'Only response_type=code is supported.' };
    if (strict && p.code_challenge_method !== 'S256') return { err: 'PKCE S256 is required.' };
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge || '')) return { err: 'Missing or invalid PKCE code_challenge.' };
    return { c };
  }

  function loginPage(p: Record<string, string>, c: OAuthClient, msg: string, nonce: string): string {
    const csrfExp = Date.now() + CSRF_TTL * 1000;
    const csrfToken = signCsrf(p.client_id || '', p.code_challenge || '', csrfExp);
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'scope', 'resource']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k] || '')}">`)
      .concat([
        `<input type="hidden" name="csrf" value="${esc(csrfToken)}">`,
        `<input type="hidden" name="csrf_exp" value="${csrfExp}">`,
      ])
      .join('');
    const nodeLabel = hostRole ? `${serviceName} · ${hostRole}` : serviceName;
    const alertHtml = msg
      ? `<div class="alert" role="alert">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <span>${esc(msg)}</span>
        </div>`
      : '';

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>Authorize · ${esc(serviceName)}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="shell">
    <section class="card" aria-labelledby="auth-title">
      <header class="header">
        <div class="mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <div class="title-group">
          <h1 id="auth-title">Authorize Access</h1>
          <p class="subtitle">Enter your MCP password to continue</p>
        </div>
      </header>

      <div class="meta-box">
        <div class="meta-row">
          <span class="meta-label">Node</span>
          <span class="badge"><span class="dot" aria-hidden="true"></span>${esc(nodeLabel)}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Client</span>
          <span class="meta-value" title="${esc(c.name || 'MCP client')}">${esc(c.name || 'MCP client')}</span>
        </div>
      </div>

      ${alertHtml}

      <form method="post" action="/authorize" id="auth-form">
        ${hidden}
        <label for="mcp-password">Password</label>
        <div class="input-wrap">
          <input
            id="mcp-password"
            type="password"
            name="password"
            placeholder="Enter access password"
            autocomplete="current-password"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            enterkeyhint="go"
            required
            autofocus
          >
          <button type="button" class="toggle-btn" id="toggle-pw" aria-label="Show password" aria-pressed="false">
            <svg id="eye-open" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            <svg id="eye-off" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
          </button>
        </div>
        <button type="submit" class="submit-btn" id="submit-btn">Authorize &amp; Connect</button>
      </form>
    </section>

    <footer class="footer">
      <span class="footer-host">${esc(publicHost)}</span>
      <span>OAuth 2.1 · PKCE</span>
    </footer>
  </main>

  <script nonce="${nonce}">
    (function () {
      var input = document.getElementById('mcp-password');
      var toggle = document.getElementById('toggle-pw');
      var eyeOpen = document.getElementById('eye-open');
      var eyeOff = document.getElementById('eye-off');
      var form = document.getElementById('auth-form');
      var btn = document.getElementById('submit-btn');

      if (toggle && input) {
        toggle.addEventListener('click', function () {
          var show = input.type === 'password';
          input.type = show ? 'text' : 'password';
          toggle.setAttribute('aria-pressed', String(show));
          toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
          if (eyeOpen) eyeOpen.hidden = show;
          if (eyeOff) eyeOff.hidden = !show;
          input.focus();
        });
      }

      if (form && btn) {
        form.addEventListener('submit', function () {
          btn.disabled = true;
          btn.textContent = 'Authorizing…';
        });
      }
    })();
  </script>
</body>
</html>`;
  }

  function errorPage(title: string, msg: string, status: number): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>${esc(title)} · ${esc(serviceName)}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="shell">
    <section class="card" role="alert">
      <header class="header">
        <div class="mark error" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        </div>
        <div class="title-group">
          <h1>${esc(title)}</h1>
          <p class="subtitle">${esc(serviceName)}</p>
        </div>
      </header>
      <p class="err-body">${esc(msg)}</p>
      <div class="err-code">
        <span>${esc(publicHost)}</span>
        <span>HTTP ${status}</span>
      </div>
    </section>
  </main>
</body>
</html>`;
  }

  function isLocked(): boolean {
    const now = Date.now();
    while (fails.length && fails[0] < now - 600_000) fails.shift();
    return fails.length >= MAX_ATTEMPTS;
  }

  async function handleAuthorize(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method === 'GET') {
      const p = Object.fromEntries(url.searchParams);
      const r = checkAuthParams(p, true);
      if (r.err || !r.c) return sendHtml(res, 400, errorPage('Request Rejected', r.err || 'Invalid authorization request.', 400));
      const nonce = rand(16);
      return sendHtml(res, 200, loginPage(p, r.c, '', nonce), nonce);
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
    let p: Record<string, string>;
    try {
      p = Object.fromEntries(new URLSearchParams(await readBody(req)));
    } catch {
      return sendHtml(res, 400, errorPage('Request Rejected', 'Malformed form submission.', 400));
    }
    const r = checkAuthParams(p, false);
    if (r.err || !r.c) return sendHtml(res, 400, errorPage('Request Rejected', r.err || 'Invalid authorization request.', 400));
    if (!verifyCsrf(p)) {
      const nonce = rand(16);
      return sendHtml(res, 403, loginPage(p, r.c, 'Authorization form expired. Please try again.', nonce), nonce);
    }
    if (isLocked()) {
      return sendHtml(
        res,
        429,
        errorPage('Too Many Attempts', 'Access is temporarily locked after repeated failed attempts. Please wait 10 minutes and try again.', 429),
      );
    }
    if (!p.password || !verifyPassword(p.password, cfg)) {
      fails.push(Date.now());
      const left = Math.max(0, MAX_ATTEMPTS - fails.length);
      const hint = left > 0 ? `Incorrect password. ${left} attempt${left === 1 ? '' : 's'} remaining.` : 'Incorrect password. Next attempt will be rate-limited.';
      const nonce = rand(16);
      return sendHtml(res, 403, loginPage(p, r.c, hint, nonce), nonce);
    }
    const code = rand(32);
    codes[code] = {
      client_id: p.client_id,
      redirect_uri: p.redirect_uri,
      challenge: p.code_challenge,
      exp: Date.now() + CODE_TTL * 1000,
    };
    const u = new URL(p.redirect_uri);
    u.searchParams.set('code', code);
    if (p.state) u.searchParams.set('state', p.state);
    console.log('oauth: authorize ok client=' + p.client_id);
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  function issue(client_id: string): Record<string, unknown> {
    const access = rand(32);
    const refresh = rand(32);
    state.access[sha(access)] = { client_id, exp: Date.now() + ACCESS_TTL * 1000 };
    state.refresh[sha(refresh)] = { client_id, exp: Date.now() + REFRESH_TTL * 1000 };
    save();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'mcp' };
  }

  async function handleToken(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid_request' });
    }
    const auth = clientAuth(req, form);
    if (!auth) return sendJson(res, 401, { error: 'invalid_client' });
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      const code = form.get('code') || '';
      const rec = codes[code];
      delete codes[code];
      if (!rec || rec.exp < Date.now() || rec.client_id !== auth.id || rec.redirect_uri !== form.get('redirect_uri')) {
        return sendJson(res, 400, { error: 'invalid_grant' });
      }
      const verifier = form.get('code_verifier') || '';
      const calc = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || !safeEq(calc, rec.challenge)) return sendJson(res, 400, { error: 'invalid_grant' });
      console.log('oauth: token issued (code) client=' + auth.id);
      return sendJson(res, 200, issue(auth.id));
    }
    if (grant === 'refresh_token') {
      const key = sha(form.get('refresh_token') || '');
      const rec = state.refresh[key];
      if (!rec || rec.exp < Date.now() || rec.client_id !== auth.id) return sendJson(res, 400, { error: 'invalid_grant' });
      delete state.refresh[key];
      console.log('oauth: token issued (refresh) client=' + auth.id);
      return sendJson(res, 200, issue(auth.id));
    }
    return sendJson(res, 400, { error: 'unsupported_grant_type' });
  }

  return {
    bearerOk,
    unauthorizedHeader: () => ({
      'www-authenticate': `Bearer resource_metadata="${cleanPublicUrl}/.well-known/oauth-protected-resource"`,
    }),
    flush: () => {
      try {
        save();
      } catch {
        /* ignore */
      }
    },
    async handleOAuthRoute(req, res, url) {
      const p = url.pathname;
      if (p.startsWith('/.well-known/oauth-protected-resource')) {
        sendJson(res, 200, protectedMeta);
        return true;
      }
      if (p.startsWith('/.well-known/oauth-authorization-server') || p.startsWith('/.well-known/openid-configuration')) {
        sendJson(res, 200, asMeta);
        return true;
      }
      if (p === '/register' && req.method === 'POST') {
        await handleRegister(req, res);
        return true;
      }
      if (p === '/authorize') {
        await handleAuthorize(req, res, url);
        return true;
      }
      if (p === '/token' && req.method === 'POST') {
        await handleToken(req, res);
        return true;
      }
      return false;
    },
  };
}
