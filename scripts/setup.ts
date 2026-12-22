#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import { hashPassword } from '../src/core/oauth.ts';

type NodeRole = 'vps' | 'termux' | 'macos' | 'ubuntu';
type TransportMode = 'ssh' | 'http';

interface ProbedHealthNode {
  port: number;
  service: string;
  hostRole: string;
  platform: string;
  nodeVersion: string;
}

interface ProbedPm2App {
  name: string;
  status: string;
  port: string;
  role: string;
  publicUrl: string;
}

interface VpsProbeResult {
  ok: boolean;
  hostname: string;
  usedPorts: Set<number>;
  healthNodes: ProbedHealthNode[];
  otherMcpRangePorts: number[];
  pm2Apps: ProbedPm2App[];
  error?: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const ENV_FILE = path.join(ROOT_DIR, '.env');
const SECRETS_DIR = path.join(ROOT_DIR, 'secrets');
const SHIM_FILE = path.join(SECRETS_DIR, 'shim.json');
const TOKEN_FILE = path.join(ROOT_DIR, 'token');
const KEY_DIR = path.join(ROOT_DIR, 'key');
const DEFAULT_KEY_FILE = path.join(KEY_DIR, 'mcp_tunnel');
const MANAGED_ENV_KEYS = [
  'MCP_NAME',
  'HOST_ROLE',
  'HOST',
  'PORT',
  'PUBLIC_URL',
  'MCP_TUNNEL',
  'MCP_TUNNEL_MODE',
  'MCP_VPS',
  'MCP_VPS_PORT',
  'MCP_REMOTE_BIND',
  'MCP_LOCAL_TARGET',
  'MCP_TUNNEL_KEY',
];

const randB64Url = (bytes: number): string => crypto.randomBytes(bytes).toString('base64url');

/** Print copy-pasteable output with no side borders so terminal selection stays clean. */
function printCopyBlock(title: string, lines: string[]): void {
  console.log('');
  console.log(`=== ${title} ===`);
  console.log('');
  console.log(lines.join('\n'));
  console.log('');
}

function detectDefaultRole(): NodeRole {
  if (Boolean(process.env.TERMUX_VERSION) || fs.existsSync('/data/data/com.termux/files/usr')) return 'termux';
  if (process.platform === 'darwin') return 'macos';
  return 'vps';
}

function defaultPreferredPort(role: NodeRole): number {
  if (role === 'termux') return 18081;
  if (role === 'ubuntu') return 18082;
  if (role === 'vps') return 18083;
  if (role === 'macos') return 18084;
  return 18081;
}

function probeLocalUsedPorts(): Set<number> {
  const used = new Set<number>();
  const cmd =
    process.platform === 'darwin'
      ? `lsof -iTCP -sTCP:LISTEN -P -n 2>/dev/null | awk '{print $9}' | sed -n 's/.*:\\([0-9][0-9]*\\)$/\\1/p' | sort -nu`
      : `(ss -tln 2>/dev/null || netstat -tln 2>/dev/null || true) | awk '{print $4}' | sed -n 's/.*:\\([0-9][0-9]*\\)$/\\1/p' | sort -nu`;
  const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout) {
    for (const line of res.stdout.split(/\r?\n/)) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 0) used.add(n);
    }
  }
  return used;
}

function killLocalPort(port: number): boolean {
  const findPidsCmd =
    process.platform === 'darwin'
      ? `lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true`
      : `ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u`;
  const pidRes = spawnSync('sh', ['-c', findPidsCmd], { encoding: 'utf8' });
  const listenerPids = new Set(
    (pidRes.stdout || '')
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );

  // Stop any PM2 app owning the listener (or its parent) first so PM2 won't immediately respawn it.
  if (listenerPids.size > 0) {
    const pm2Res = spawnSync('pm2', ['jlist'], { encoding: 'utf8' });
    if (pm2Res.status === 0 && pm2Res.stdout) {
      try {
        const apps = JSON.parse(pm2Res.stdout) as Array<{
          name?: string;
          pid?: number;
          pm2_env?: { status?: string };
        }>;
        const ppidByPid = new Map<number, number>();
        const psRes = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
        if (psRes.status === 0 && psRes.stdout) {
          for (const line of psRes.stdout.split(/\r?\n/)) {
            const m = line.trim().match(/^(\d+)\s+(\d+)$/);
            if (m) ppidByPid.set(Number(m[1]), Number(m[2]));
          }
        }
        for (const app of apps) {
          if (!app.name || !app.pid || app.pm2_env?.status !== 'online') continue;
          let matched = listenerPids.has(app.pid);
          if (!matched) {
            for (const lp of listenerPids) {
              if (ppidByPid.get(lp) === app.pid) {
                matched = true;
                break;
              }
            }
          }
          if (matched) {
            spawnSync('pm2', ['stop', app.name], { stdio: 'ignore' });
          }
        }
      } catch {
        /* ignore unparseable pm2 jlist */
      }
    }
  }

  const cmd =
    process.platform === 'darwin'
      ? `pids=$(lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true); [ -n "$pids" ] && kill -TERM $pids 2>/dev/null && sleep 1; pids=$(lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true); [ -n "$pids" ] && kill -KILL $pids 2>/dev/null || true`
      : `if command -v fuser >/dev/null 2>&1; then fuser -k ${port}/tcp 2>/dev/null || true; else pids=$(ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u); [ -n "$pids" ] && kill -TERM $pids 2>/dev/null || true; fi`;
  const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
  return res.status === 0;
}

function killVpsPort(vpsUser: string, vpsHost: string, vpsPort: string, port: number): boolean {
  const target = `${vpsUser}@${vpsHost}`;
  const remoteScript = [
    `pids=$(ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u)`,
    'if [ -n "$pids" ]; then',
    '  kill -TERM $pids 2>/dev/null || true',
    '  sleep 1',
    `  rem=$(ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u)`,
    '  [ -n "$rem" ] && kill -KILL $rem 2>/dev/null || true',
    '  echo "killed:$pids"',
    'elif command -v fuser >/dev/null 2>&1; then',
    `  fuser -k ${port}/tcp 2>/dev/null && echo "killed:fuser" || echo "none"`,
    'else',
    '  echo "none"',
    'fi',
  ].join('\n');

  p.log.info(`Stopping process on Core VPS port ${port} (${target})...`);
  const res = spawnSync(
    'ssh',
    ['-p', vpsPort, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', target, 'sh', '-s'],
    { input: remoteScript, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8' },
  );
  return res.status === 0;
}

function pickSuggestedFreePort(preferred: number, blockedPorts: Set<number>): number {
  if (!blockedPorts.has(preferred)) return preferred;
  for (let pt = 18081; pt <= 18199; pt++) {
    if (!blockedPorts.has(pt)) return pt;
  }
  for (let pt = 18200; pt <= 60000; pt++) {
    if (!blockedPorts.has(pt)) return pt;
  }
  return preferred;
}

function defaultNodeName(role: NodeRole): string {
  if (role === 'vps') return 'omni-mcp-vps';
  if (role === 'termux') return 'omni-mcp-termux';
  if (role === 'macos') return 'omni-mcp-macos';
  return 'omni-mcp-ubuntu';
}

function defaultSubdomain(role: NodeRole): string {
  if (role === 'vps') return 'https://vps-mcp.example.com';
  if (role === 'termux') return 'https://termux-mcp.example.com';
  if (role === 'macos') return 'https://macos-mcp.example.com';
  return 'https://ubuntu-mcp.example.com';
}

function remoteAuthorizedKeysPath(vpsUser: string): string {
  return vpsUser === 'root'
    ? '/root/.ssh/authorized_keys'
    : `/home/${vpsUser}/.ssh/authorized_keys`;
}

function formatAuthorizedKeysEntry(
  pubKey: string,
  mcpName: string,
  role: NodeRole,
  publicHost: string,
  port: string,
  restricted: boolean,
): { commentLine: string; keyLine: string } {
  const dateStr = new Date().toISOString().slice(0, 10);
  const commentLine = `# Omni-MCP reverse tunnel: ${mcpName} (${role}, ${publicHost}) -> 127.0.0.1:${port} [added ${dateStr}]`;
  const keyLine = restricted
    ? `restrict,port-forwarding,permitlisten="127.0.0.1:${port}",command="/bin/false" ${pubKey}`
    : pubKey;
  return { commentLine, keyLine };
}

function abortIfCancelled<T>(val: T | symbol): T {
  if (p.isCancel(val)) {
    p.cancel('Setup cancelled. No changes were applied.');
    process.exit(0);
  }
  return val;
}

function readExistingEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(ENV_FILE)) return out;
  for (const raw of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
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

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return urlStr.replace(/^https?:\/\//, '').split('/')[0];
  }
}

function probeCoreVps(vpsUser: string, vpsHost: string, vpsPort: string): VpsProbeResult {
  const target = `${vpsUser}@${vpsHost}`;
  const remoteScript = [
    'echo "___OMNI_PROBE_START___"',
    'echo "HOST=$(hostname 2>/dev/null || echo unknown)"',
    `PORTS=$( (ss -tln 2>/dev/null || netstat -tln 2>/dev/null || true) | awk '{print $4}' | sed -n 's/.*:\\([0-9][0-9]*\\)$/\\1/p' | sort -nu )`,
    `echo "ALL_PORTS=$(echo "$PORTS" | tr '\\n' ',' | sed 's/,$//')"`,
    'for pt in $PORTS; do',
    '  if { [ "$pt" -ge 8080 ] && [ "$pt" -le 8099 ]; } || { [ "$pt" -ge 18080 ] && [ "$pt" -le 18199 ]; }; then',
    `    h=$(curl -fsS --max-time 2 "http://127.0.0.1:\${pt}/health" 2>/dev/null | tr '\\n' ' ' || true)`,
    '    if [ -n "$h" ]; then',
    '      echo "HEALTH|${pt}|${h}"',
    '    else',
    '      echo "LISTEN|${pt}"',
    '    fi',
    '  fi',
    'done',
    'if command -v pm2 >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then',
    `  pm2 jlist 2>/dev/null | node -e 'try{const a=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const x of a){const n=x.name||"";if(/mcp|omni/i.test(n)){const e=x.pm2_env||{};console.log(["PM2",n,e.status||"",e.PORT||"",e.HOST_ROLE||"",e.PUBLIC_URL||""].join("|"));}}}catch{}' 2>/dev/null || true`,
    'fi',
    'echo "___OMNI_PROBE_END___"',
  ].join('\n');

  p.log.info(
    `Probing ${target} (port ${vpsPort}) for running MCP nodes and used ports... (uses your existing SSH key or prompts once if needed)`,
  );

  const res = spawnSync(
    'ssh',
    ['-p', vpsPort, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', target, 'sh', '-s'],
    {
      input: remoteScript,
      stdio: ['pipe', 'pipe', 'inherit'],
      encoding: 'utf8',
    },
  );

  if (res.status !== 0) {
    return {
      ok: false,
      hostname: '',
      usedPorts: new Set<number>(),
      healthNodes: [],
      otherMcpRangePorts: [],
      pm2Apps: [],
      error: `SSH probe exited with status ${res.status ?? 'unknown'}`,
    };
  }

  const out = res.stdout || '';
  const startIdx = out.indexOf('___OMNI_PROBE_START___');
  const endIdx = out.indexOf('___OMNI_PROBE_END___');
  const block =
    startIdx >= 0 && endIdx > startIdx
      ? out.slice(startIdx + '___OMNI_PROBE_START___'.length, endIdx)
      : out;

  const usedPorts = new Set<number>();
  const healthNodes: ProbedHealthNode[] = [];
  const otherMcpRangePorts: number[] = [];
  const pm2Apps: ProbedPm2App[] = [];
  let hostname = vpsHost;

  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('HOST=')) {
      hostname = line.slice(5).trim() || vpsHost;
    } else if (line.startsWith('ALL_PORTS=')) {
      for (const tok of line.slice(10).split(',')) {
        const n = Number(tok.trim());
        if (Number.isInteger(n) && n > 0) usedPorts.add(n);
      }
    } else if (line.startsWith('HEALTH|')) {
      const parts = line.split('|');
      const port = Number(parts[1]);
      const jsonStr = parts.slice(2).join('|');
      try {
        const parsed = JSON.parse(jsonStr) as {
          service?: string;
          host_role?: string;
          platform?: string;
          node?: string;
        };
        healthNodes.push({
          port,
          service: parsed.service || 'omni-mcp',
          hostRole: parsed.host_role || 'unknown',
          platform: parsed.platform || 'unknown',
          nodeVersion: parsed.node || '',
        });
      } catch {
        otherMcpRangePorts.push(port);
      }
    } else if (line.startsWith('LISTEN|')) {
      const port = Number(line.slice(7));
      if (Number.isInteger(port) && port > 0) otherMcpRangePorts.push(port);
    } else if (line.startsWith('PM2|')) {
      const [, name, status, port, role, publicUrl] = line.split('|');
      pm2Apps.push({
        name: name || 'unknown',
        status: status || 'unknown',
        port: port || '',
        role: role || '',
        publicUrl: publicUrl || '',
      });
    }
  }

  return {
    ok: true,
    hostname,
    usedPorts,
    healthNodes,
    otherMcpRangePorts,
    pm2Apps,
  };
}

function generateSshKey(keyPath: string, comment: string): string {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const res = spawnSync(
    'ssh-keygen',
    ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`ssh-keygen failed: ${res.stderr || res.stdout || 'unknown error'}`);
  }
  fs.chmodSync(keyPath, 0o600);
  return fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
}

function installPublicKeyToVps(
  pubKey: string,
  vpsUser: string,
  vpsHost: string,
  vpsPort: string,
  mcpName: string,
  role: NodeRole,
  publicHost: string,
  port: string,
  restricted: boolean,
): boolean {
  const target = `${vpsUser}@${vpsHost}`;
  const remotePath = remoteAuthorizedKeysPath(vpsUser);
  const { commentLine, keyLine } = formatAuthorizedKeysEntry(
    pubKey,
    mcpName,
    role,
    publicHost,
    port,
    restricted,
  );
  const escComment = commentLine.replace(/'/g, `'\\''`);
  const escKey = keyLine.replace(/'/g, `'\\''`);

  const remoteCmd = [
    'mkdir -p ~/.ssh && chmod 700 ~/.ssh',
    'touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
    `if grep -qxF '${escKey}' ~/.ssh/authorized_keys; then echo "already_present"; else printf '\\n%s\\n%s\\n' '${escComment}' '${escKey}' >> ~/.ssh/authorized_keys; echo "appended"; fi`,
  ].join(' && ');

  printCopyBlock('VPS authorized_keys Update Preview', [
    `Target VPS : ${target} (SSH port ${vpsPort})`,
    `Target file: ${remotePath} (append-only; existing keys are untouched)`,
    '',
    commentLine,
    keyLine,
  ]);

  p.log.info(
    `Updating ${remotePath} on ${target} (uses your existing SSH key or prompts once for password)...`,
  );
  const res = spawnSync(
    'ssh',
    ['-p', vpsPort, '-o', 'StrictHostKeyChecking=accept-new', target, remoteCmd],
    { stdio: 'inherit' },
  );
  return res.status === 0;
}

function formatNginxSnippet(domain: string, port: string): string {
  return [
    `server {`,
    `    listen 443 ssl http2;`,
    `    server_name ${domain};`,
    ``,
    `    # Managed by Certbot (or your TLS certificates)`,
    `    ssl_certificate     /etc/letsencrypt/live/${domain}/fullchain.pem;`,
    `    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;`,
    ``,
    `    location / {`,
    `        proxy_pass http://127.0.0.1:${port};`,
    `        proxy_http_version 1.1;`,
    `        proxy_set_header Host $host;`,
    `        proxy_set_header X-Real-IP $remote_addr;`,
    `        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
    `        proxy_set_header X-Forwarded-Proto $scheme;`,
    `        proxy_buffering off;`,
    `        proxy_read_timeout 300s;`,
    `        proxy_send_timeout 300s;`,
    `    }`,
    `}`,
  ].join('\n');
}

function formatCaddySnippet(domain: string, port: string): string {
  return [
    `${domain} {`,
    `    reverse_proxy 127.0.0.1:${port} {`,
    `        flush_interval -1`,
    `    }`,
    `}`,
  ].join('\n');
}

async function main(): Promise<void> {
  console.clear();
  p.intro('Omni-MCP Setup Wizard');

  const existingEnv = readExistingEnv();
  const detectedRole = detectDefaultRole();
  const localUsedPorts = probeLocalUsedPorts();

  p.note(
    [
      'Omni-MCP uses a hub-and-spoke topology:',
      '  • Core Node (VPS): public server running Nginx/Caddy + TLS.',
      '  • Spoke Nodes (Termux, macOS, Ubuntu): connect to the Core VPS',
      '    via a persistent SSH reverse tunnel (or direct HTTPS).',
      '',
      'To keep things simple, each node uses the SAME port number locally',
      'and on the Core VPS — only one port to remember.',
    ].join('\n'),
    'Architecture Overview',
  );

  // 1. Node role
  const role = abortIfCancelled(
    await p.select<NodeRole>({
      message: 'Which node role will this Omni-MCP instance run for?',
      initialValue: (existingEnv.HOST_ROLE as NodeRole) || detectedRole,
      options: [
        { value: 'vps', label: 'VPS (Core Hub Node)', hint: 'Public server; other nodes tunnel here' },
        { value: 'termux', label: 'Termux (Android)', hint: 'Phone spoke node + Termux:API tools' },
        { value: 'macos', label: 'macOS', hint: 'Mac spoke node + AppleScript/Homebrew/native tools' },
        { value: 'ubuntu', label: 'Ubuntu / Linux', hint: 'Desktop or LAN server spoke node' },
      ],
    }),
  );

  // 2. Node identity & public domain
  const mcpName = abortIfCancelled(
    await p.text({
      message: 'Node service name (MCP_NAME):',
      initialValue: existingEnv.MCP_NAME || defaultNodeName(role),
      validate: (v) => (!v?.trim() ? 'Service name is required' : undefined),
    }),
  ).trim();

  const publicUrl = abortIfCancelled(
    await p.text({
      message: 'Public HTTPS domain/subdomain for this node (PUBLIC_URL):',
      placeholder: defaultSubdomain(role),
      initialValue: existingEnv.PUBLIC_URL || '',
      validate: (v) => {
        if (!v?.trim()) return 'Public URL is required for OAuth metadata';
        try {
          const u = new URL(v.trim());
          if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
            return 'Use https:// for public domains (http:// is only for localhost)';
          }
        } catch {
          return 'Enter a valid URL like https://macos-mcp.yourdomain.com';
        }
      },
    }),
  )
    .trim()
    .replace(/\/+$/, '');

  const publicHost = extractHost(publicUrl);

  p.note(
    [
      `Make sure DNS points ${publicHost} to your Core VPS public IP`,
      'and configure your reverse proxy (Nginx, Caddy, Cloudflare Tunnel, etc.)',
      'to forward HTTPS traffic to the port selected below.',
    ].join('\n'),
    'Domain / Subdomain Requirement',
  );

  // 3. Transport, VPS probe & unified port selection
  let transport: TransportMode = 'http';
  let vpsHost = '';
  let vpsPort = '22';
  let vpsUser = 'root';
  let nodePort = String(defaultPreferredPort(role));
  let tunnelKeyPath = existingEnv.MCP_TUNNEL_KEY || DEFAULT_KEY_FILE;
  let pubKeyContent = '';
  let keyInstalledOnVps = false;

  if (role !== 'vps') {
    transport = abortIfCancelled(
      await p.select<TransportMode>({
        message: 'How will this spoke node connect to your Core VPS?',
        initialValue: (existingEnv.MCP_TUNNEL_MODE as TransportMode) || 'ssh',
        options: [
          {
            value: 'ssh',
            label: 'SSH Reverse Tunnel to Core VPS (recommended)',
            hint: 'Works behind NAT, Wi-Fi, hotspot, or mobile data',
          },
          {
            value: 'http',
            label: 'Direct HTTP / HTTPS (no SSH tunnel)',
            hint: 'Use if this node has its own reverse proxy or Cloudflare/Tailscale route',
          },
        ],
      }),
    );
  }

  if (transport === 'ssh') {
    const existingVps = existingEnv.MCP_VPS || '';
    const [prevUser, prevHost] = existingVps.includes('@') ? existingVps.split('@') : ['', existingVps];

    vpsHost = abortIfCancelled(
      await p.text({
        message: 'Core VPS IP address or hostname:',
        placeholder: '203.0.113.10',
        initialValue: prevHost || '',
        validate: (v) => (!v?.trim() ? 'VPS IP or hostname is required' : undefined),
      }),
    ).trim();

    vpsPort = abortIfCancelled(
      await p.text({
        message: 'Core VPS SSH port:',
        initialValue: existingEnv.MCP_VPS_PORT || '22',
        validate: (v) => {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 1 || n > 65535) return 'Enter a valid SSH port (1–65535)';
        },
      }),
    ).trim();

    vpsUser = abortIfCancelled(
      await p.text({
        message: 'Core VPS SSH username:',
        placeholder: 'root (or dedicated mcp-tunnel user)',
        initialValue: prevUser || 'root',
        validate: (v) => (!v?.trim() ? 'SSH username is required' : undefined),
      }),
    ).trim();

    // Probe Core VPS for currently running MCP nodes & used ports
    const shouldProbe = abortIfCancelled(
      await p.confirm({
        message: `Inspect ${vpsUser}@${vpsHost} now to check running MCP nodes and find a free port?`,
        initialValue: true,
      }),
    );

    let probeResult: VpsProbeResult | null = null;
    const combinedUsedPorts = new Set<number>(localUsedPorts);

    if (shouldProbe) {
      probeResult = probeCoreVps(vpsUser, vpsHost, vpsPort);
      if (probeResult.ok) {
        for (const pt of probeResult.usedPorts) combinedUsedPorts.add(pt);

        const summaryLines: string[] = [`Host: ${probeResult.hostname} (${vpsHost})`];

        if (probeResult.healthNodes.length > 0) {
          summaryLines.push('', 'Active MCP endpoints reachable on VPS localhost:');
          for (const node of probeResult.healthNodes) {
            const kind = node.hostRole === 'vps' ? 'VPS local' : 'SSH tunnel';
            summaryLines.push(
              `  • 127.0.0.1:${node.port}  ${node.service} (${node.hostRole}/${node.platform}) [${kind}]`,
            );
          }
        } else {
          summaryLines.push('', 'No running Omni-MCP endpoints detected on ports 8080–8099 or 18080–18199.');
        }

        if (probeResult.pm2Apps.length > 0) {
          summaryLines.push('', 'PM2 MCP processes on VPS:');
          for (const app of probeResult.pm2Apps) {
            const meta = [app.status, app.port ? `port ${app.port}` : '', app.publicUrl].filter(Boolean).join(' · ');
            summaryLines.push(`  • ${app.name} (${meta})`);
          }
        }

        if (probeResult.otherMcpRangePorts.length > 0) {
          summaryLines.push(
            '',
            `Other occupied ports in MCP range: ${probeResult.otherMcpRangePorts.join(', ')}`,
          );
        }

        const prevPort =
          Number(existingEnv.MCP_REMOTE_BIND?.split(':')[1]) ||
          Number(existingEnv.PORT) ||
          defaultPreferredPort(role);
        const suggested = pickSuggestedFreePort(prevPort, combinedUsedPorts);
        summaryLines.push(
          '',
          `Suggested free port (unused on BOTH this ${role} device and Core VPS): ${suggested}`,
        );

        p.note(summaryLines.join('\n'), 'Core VPS Inspection Results');
      } else {
        p.log.warn(
          `Could not probe ${vpsUser}@${vpsHost} (${probeResult.error || 'connection failed'}). Falling back to local port check.`,
        );
      }
    }

    const prevPort =
      Number(existingEnv.MCP_REMOTE_BIND?.split(':')[1]) ||
      Number(existingEnv.PORT) ||
      defaultPreferredPort(role);
    const suggestedPort = pickSuggestedFreePort(prevPort, combinedUsedPorts);

    p.note(
      [
        'Unified Port Setup (same port on both sides):',
        `  • This ${role} device listens locally on 127.0.0.1:${suggestedPort}`,
        `  • The SSH tunnel binds to 127.0.0.1:${suggestedPort} on your Core VPS`,
        `  • Nginx/Caddy proxies https://${publicHost} -> http://127.0.0.1:${suggestedPort}`,
        '',
        `Press Enter to accept ${suggestedPort} (verified free), or enter an existing port to kill & reuse it.`,
      ].join('\n'),
      'Choosing Your MCP Port',
    );

    while (true) {
      const chosen = abortIfCancelled(
        await p.text({
          message: `MCP port (used on BOTH this ${role} device and Core VPS):`,
          initialValue: String(suggestedPort),
          validate: (v) => {
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1024 || n > 65535) return 'Enter a valid port (1024–65535)';
          },
        }),
      ).trim();

      const n = Number(chosen);
      const usedOnVps = Boolean(probeResult?.ok && probeResult.usedPorts.has(n));
      const usedLocally = localUsedPorts.has(n);

      if (!usedOnVps && !usedLocally) {
        nodePort = chosen;
        break;
      }

      const conflictReasons: string[] = [];
      if (usedOnVps) {
        const vpsNode = probeResult?.healthNodes.find((h) => h.port === n);
        conflictReasons.push(
          vpsNode
            ? `Core VPS (${vpsHost}): currently used by ${vpsNode.service} (${vpsNode.hostRole}/${vpsNode.platform})`
            : `Core VPS (${vpsHost}): another process is listening on port ${n}`,
        );
      }
      if (usedLocally) {
        conflictReasons.push(`This ${role} device: a local process is already listening on port ${n}`);
      }

      p.log.warn(`Port ${n} is currently in use:\n  • ${conflictReasons.join('\n  • ')}`);

      const conflictAction = abortIfCancelled(
        await p.select<'pick_other' | 'kill_and_reuse' | 'keep_anyway'>({
          message: `Port ${n} is occupied. What would you like to do?`,
          options: [
            {
              value: 'pick_other',
              label: `Pick a different free port (recommended, e.g. ${suggestedPort})`,
              hint: 'Safest — leaves existing services running',
            },
            {
              value: 'kill_and_reuse',
              label: `Kill the process on port ${n} and reuse it`,
              hint: 'Warning: terminates the running service/tunnel on that port',
            },
            {
              value: 'keep_anyway',
              label: `Keep port ${n} without killing now`,
              hint: 'Use if PM2 will reload this same node at the end',
            },
          ],
        }),
      );

      if (conflictAction === 'pick_other') continue;

      if (conflictAction === 'kill_and_reuse') {
        const confirmedKill = abortIfCancelled(
          await p.confirm({
            message: `WARNING: Stop/kill the process holding port ${n} (${[usedOnVps ? 'Core VPS' : '', usedLocally ? `this ${role} device` : ''].filter(Boolean).join(' & ')}) so this node can reuse it?`,
            initialValue: false,
          }),
        );
        if (!confirmedKill) continue;

        if (usedLocally) {
          killLocalPort(n);
          localUsedPorts.delete(n);
          p.log.success(`Stopped local process on port ${n}.`);
        }
        if (usedOnVps) {
          const ok = killVpsPort(vpsUser, vpsHost, vpsPort, n);
          if (ok) {
            probeResult?.usedPorts.delete(n);
            p.log.success(`Stopped Core VPS process on port ${n}.`);
          } else {
            p.log.warn(`Could not automatically kill port ${n} on Core VPS. You may need to stop it manually.`);
          }
        }
      }

      nodePort = chosen;
      break;
    }

    const authKeysTarget = remoteAuthorizedKeysPath(vpsUser);
    p.note(
      [
        'Why a dedicated tunnel key?',
        `  • Local private key : ${tunnelKeyPath} (stays on this device, mode 0600)`,
        `  • Local public key  : ${tunnelKeyPath}.pub`,
        `  • VPS file updated  : ${authKeysTarget} (only the public key + a descriptive comment line are appended)`,
        '',
        'Keeping this separate from your personal ~/.ssh key lets PM2 auto-reconnect',
        'without a passphrase and locks the key to port-forwarding only (no shell).',
      ].join('\n'),
      'Dedicated SSH Tunnel Key Paths',
    );

    // Ask user first before generating/saving dedicated tunnel SSH key
    const keyExists = fs.existsSync(tunnelKeyPath);
    const sshAuthChoice = abortIfCancelled(
      await p.select<'save_and_install' | 'save_local_only' | 'keep_existing' | 'skip'>({
        message: keyExists
          ? `A dedicated tunnel key already exists at ${path.relative(ROOT_DIR, tunnelKeyPath)}. How should tunnel SSH auth be configured?`
          : `Create dedicated tunnel key (${path.relative(ROOT_DIR, tunnelKeyPath)}) for PM2 to auto-reconnect?`,
        options: [
          ...(keyExists
            ? [
                {
                  value: 'keep_existing' as const,
                  label: 'Keep existing tunnel key',
                  hint: path.relative(ROOT_DIR, tunnelKeyPath),
                },
              ]
            : []),
          {
            value: 'save_and_install' as const,
            label: keyExists
              ? `Generate new key & append public key + comment to VPS ${authKeysTarget}`
              : `Yes — generate key & append public key + comment to VPS ${authKeysTarget}`,
            hint: 'Private key stays local; uses your existing SSH login (or one-time password)',
          },
          {
            value: 'save_local_only' as const,
            label: keyExists
              ? 'Generate new key locally only (I will update VPS authorized_keys manually)'
              : 'Yes — generate key locally only (I will update VPS authorized_keys manually)',
            hint: 'Prints the exact comment + authorized_keys line to copy yourself',
          },
          {
            value: 'skip' as const,
            label: 'No — do not create a tunnel key right now',
            hint: 'You can place a key at key/mcp_tunnel later',
          },
        ],
      }),
    );

    if (sshAuthChoice === 'keep_existing') {
      if (fs.existsSync(`${tunnelKeyPath}.pub`)) {
        pubKeyContent = fs.readFileSync(`${tunnelKeyPath}.pub`, 'utf8').trim();
      }
      const installExisting = abortIfCancelled(
        await p.confirm({
          message: `Also verify/append this existing public key + comment to VPS ${authKeysTarget} for port ${nodePort}?`,
          initialValue: false,
        }),
      );
      if (installExisting && pubKeyContent) {
        const restrictKey = abortIfCancelled(
          await p.confirm({
            message: `Restrict this key on the VPS to port-forwarding 127.0.0.1:${nodePort} only? (Recommended)`,
            initialValue: true,
          }),
        );
        keyInstalledOnVps = installPublicKeyToVps(
          pubKeyContent,
          vpsUser,
          vpsHost,
          vpsPort,
          mcpName,
          role,
          publicHost,
          nodePort,
          restrictKey,
        );
      }
    } else if (sshAuthChoice === 'save_and_install' || sshAuthChoice === 'save_local_only') {
      if (keyExists) {
        fs.rmSync(tunnelKeyPath, { force: true });
        fs.rmSync(`${tunnelKeyPath}.pub`, { force: true });
      }
      const spin = p.spinner();
      spin.start(`Generating ed25519 key at ${tunnelKeyPath}...`);
      pubKeyContent = generateSshKey(tunnelKeyPath, `${mcpName}@${os.hostname()}`);
      spin.stop(`Saved private key to ${tunnelKeyPath} (mode 0600) and public key to ${tunnelKeyPath}.pub`);

      if (sshAuthChoice === 'save_and_install') {
        const restrictKey = abortIfCancelled(
          await p.confirm({
            message: `Restrict this key on the VPS to port-forwarding 127.0.0.1:${nodePort} only? (Recommended)`,
            initialValue: true,
          }),
        );
        keyInstalledOnVps = installPublicKeyToVps(
          pubKeyContent,
          vpsUser,
          vpsHost,
          vpsPort,
          mcpName,
          role,
          publicHost,
          nodePort,
          restrictKey,
        );
        if (keyInstalledOnVps) {
          p.log.success(`Updated ${authKeysTarget} on ${vpsUser}@${vpsHost}`);
        } else {
          p.log.warn(`Could not update ${authKeysTarget} automatically. Copy the lines shown below manually.`);
        }
      }
    }
  } else {
    // VPS core node or Direct HTTP spoke: check local ports for conflicts (with kill/reuse option)
    const prevPort = Number(existingEnv.PORT) || defaultPreferredPort(role);
    const suggestedPort = pickSuggestedFreePort(prevPort, localUsedPorts);

    while (true) {
      const chosen = abortIfCancelled(
        await p.text({
          message: `Local listen port on this ${role} machine (PORT):`,
          initialValue: String(suggestedPort),
          validate: (v) => {
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1024 || n > 65535) return 'Enter a valid port (1024–65535)';
          },
        }),
      ).trim();

      const n = Number(chosen);
      if (!localUsedPorts.has(n)) {
        nodePort = chosen;
        break;
      }

      p.log.warn(`Port ${n} is already in use on this ${role} machine.`);
      const conflictAction = abortIfCancelled(
        await p.select<'pick_other' | 'kill_and_reuse' | 'keep_anyway'>({
          message: `Port ${n} is occupied. What would you like to do?`,
          options: [
            {
              value: 'pick_other',
              label: `Pick a different free port (recommended, e.g. ${suggestedPort})`,
              hint: 'Leaves existing processes running',
            },
            {
              value: 'kill_and_reuse',
              label: `Kill the local process on port ${n} and reuse it`,
              hint: 'Warning: terminates whatever is currently listening on that port',
            },
            {
              value: 'keep_anyway',
              label: `Keep port ${n} without killing now`,
              hint: 'Use if PM2 will reload this same node at the end',
            },
          ],
        }),
      );

      if (conflictAction === 'pick_other') continue;

      if (conflictAction === 'kill_and_reuse') {
        const confirmedKill = abortIfCancelled(
          await p.confirm({
            message: `WARNING: Stop/kill the local process holding port ${n} so this node can reuse it?`,
            initialValue: false,
          }),
        );
        if (!confirmedKill) continue;
        killLocalPort(n);
        localUsedPorts.delete(n);
        p.log.success(`Stopped local process on port ${n}.`);
      }

      nodePort = chosen;
      break;
    }
  }

  // 4. MCP OAuth Password & Static Bearer Token
  p.note(
    [
      'Omni-MCP supports two authentication methods on /mcp:',
      '  1. OAuth 2.1 + Password (secrets/shim.json)',
      '     Used by interactive MCP clients (Gemini, Claude, Cursor, etc.)',
      '     that open a browser login page where you enter your MCP password.',
      '  2. Static Bearer Token (./token)',
      '     A direct API key sent via "Authorization: Bearer <token>" for',
      '     scripts, curl checks, automation, or non-OAuth MCP clients.',
    ].join('\n'),
    'MCP Authentication: OAuth vs. Static Bearer Token',
  );

  const hasSecrets = fs.existsSync(SHIM_FILE) && fs.existsSync(TOKEN_FILE);
  let shouldWriteSecrets = !hasSecrets;

  if (hasSecrets) {
    shouldWriteSecrets = abortIfCancelled(
      await p.confirm({
        message: 'Existing MCP OAuth credentials (secrets/shim.json & token) were found. Replace the MCP password & tokens?',
        initialValue: false,
      }),
    );
  }

  let generatedPassword = '';
  let generatedToken = '';

  if (shouldWriteSecrets) {
    const pwMode = abortIfCancelled(
      await p.select<'custom' | 'generate'>({
        message: 'How would you like to set the MCP OAuth login password?',
        options: [
          { value: 'custom', label: 'Enter my own password', hint: 'Minimum 16 characters' },
          { value: 'generate', label: 'Generate a strong random password', hint: '24-character URL-safe password' },
        ],
      }),
    );

    let mcpPassword = '';
    if (pwMode === 'custom') {
      mcpPassword = abortIfCancelled(
        await p.password({
          message: 'Enter MCP password (16+ characters):',
          validate: (v) => (!v || v.length < 16 ? 'Password must be at least 16 characters' : undefined),
        }),
      );
      const confirmPw = abortIfCancelled(
        await p.password({
          message: 'Confirm MCP password:',
          validate: (v) => (v !== mcpPassword ? 'Passwords do not match' : undefined),
        }),
      );
      void confirmPw;
    } else {
      mcpPassword = randB64Url(18);
      generatedPassword = mcpPassword;
    }

    fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
    const shimData = {
      client_id: `omni_${randB64Url(12)}`,
      password_hash: hashPassword(mcpPassword),
      client_secret: randB64Url(32),
    };
    fs.writeFileSync(SHIM_FILE, JSON.stringify(shimData, null, 2) + '\n', { mode: 0o600 });

    generatedToken = randB64Url(32);
    fs.writeFileSync(TOKEN_FILE, generatedToken + '\n', { mode: 0o600 });
    p.log.success(`Saved ${SHIM_FILE} and ${TOKEN_FILE} (mode 0600)`);
  } else {
    p.log.info('Keeping existing secrets/shim.json and token untouched.');
  }

  // 5. Write .env (unified port on both local & remote)
  let writeEnv = true;
  if (fs.existsSync(ENV_FILE)) {
    writeEnv = abortIfCancelled(
      await p.confirm({
        message: `Overwrite existing ${ENV_FILE} with these settings?`,
        initialValue: true,
      }),
    );
  }

  if (writeEnv) {
    const lines = [
      '# Generated by Omni-MCP Setup Wizard (`pnpm setup`)',
      `MCP_NAME=${mcpName}`,
      `HOST_ROLE=${role}`,
      `HOST=127.0.0.1`,
      `PORT=${nodePort}`,
      `PUBLIC_URL=${publicUrl}`,
    ];
    if (role === 'vps') {
      lines.push('MCP_TUNNEL=0', 'MCP_TUNNEL_MODE=http');
    } else if (transport === 'ssh') {
      lines.push(
        'MCP_TUNNEL=1',
        'MCP_TUNNEL_MODE=ssh',
        `MCP_VPS=${vpsUser}@${vpsHost}`,
        `MCP_VPS_PORT=${vpsPort}`,
        `MCP_REMOTE_BIND=127.0.0.1:${nodePort}`,
        `MCP_LOCAL_TARGET=127.0.0.1:${nodePort}`,
        `MCP_TUNNEL_KEY=${tunnelKeyPath}`,
      );
    } else {
      lines.push('MCP_TUNNEL=0', 'MCP_TUNNEL_MODE=http');
    }
    fs.writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 });
    p.log.success(`Saved ${ENV_FILE} (mode 0600)`);
  }

  // 6. Tailored configuration, plain-English tunnel explanation & cleanup guide (border-free)
  if (generatedPassword || generatedToken) {
    const credLines: string[] = [];
    if (generatedPassword) {
      credLines.push('MCP OAuth Password (enter this on the browser login screen for Gemini / Claude / Cursor):');
      credLines.push(generatedPassword);
      credLines.push('');
    }
    if (generatedToken) {
      credLines.push('Static Bearer Token (optional — send as "Authorization: Bearer <token>" for scripts, curl, or non-OAuth clients):');
      credLines.push(generatedToken);
      credLines.push('');
    }
    credLines.push('Save these in your password manager now.');
    printCopyBlock('Generated Credentials', credLines);
  }

  if (transport === 'ssh') {
    printCopyBlock('How This Tunnel Setup Works', [
      `This ${role} device and your Core VPS both use the SAME port: ${nodePort}.`,
      '',
      'Traffic flow:',
      `  1. MCP Client calls ${publicUrl}/mcp`,
      `  2. Nginx/Caddy on Core VPS (${vpsHost}) proxies HTTPS -> http://127.0.0.1:${nodePort}`,
      `  3. PM2 (${mcpName}-tunnel) forwards VPS 127.0.0.1:${nodePort} over SSH -> this device 127.0.0.1:${nodePort}`,
      `  4. PM2 (${mcpName}) handles the MCP request locally on this ${role} device`,
      '',
      'Because the tunnel is outbound over SSH, you do NOT need port forwarding on your router or phone.',
    ]);

    if (pubKeyContent && !keyInstalledOnVps) {
      const { commentLine, keyLine } = formatAuthorizedKeysEntry(
        pubKeyContent,
        mcpName,
        role,
        publicHost,
        nodePort,
        true,
      );
      printCopyBlock(`Core VPS authorized_keys Entry (${remoteAuthorizedKeysPath(vpsUser)})`, [
        `# Append these 2 lines to ${remoteAuthorizedKeysPath(vpsUser)} on ${vpsUser}@${vpsHost}:`,
        commentLine,
        keyLine,
      ]);
    }
  } else {
    printCopyBlock('How This Node Works', [
      `This ${role} node listens locally on 127.0.0.1:${nodePort} (no SSH reverse tunnel).`,
      `Nginx/Caddy proxies ${publicUrl} -> http://127.0.0.1:${nodePort}.`,
    ]);
  }

  printCopyBlock(`Reverse Proxy Config for ${publicHost}`, [
    `# Nginx (/etc/nginx/sites-available/${publicHost})`,
    formatNginxSnippet(publicHost, nodePort),
    '',
    '# Or Caddy (/etc/caddy/Caddyfile)',
    formatCaddySnippet(publicHost, nodePort),
  ]);

  printCopyBlock('VPS SSH Preparation & Long-Lived Sessions', [
    '1. On your Core VPS (/etc/ssh/sshd_config), ensure:',
    'AllowTcpForwarding yes',
    'GatewayPorts no',
    'TCPKeepAlive yes',
    'ClientAliveInterval 15',
    'ClientAliveCountMax 3',
    '',
    'Then run:',
    'sudo systemctl reload ssh',
    '',
    '2. Start this node with PM2:',
    'pnpm pm2:up',
    '',
    '3. Full setup, hardening & long-lived session guide:',
    'docs/SETUP_GUIDE.md',
  ]);

  const cleanupLines = [
    `# 1. Stop and remove PM2 processes on this ${role} device:`,
    transport === 'ssh'
      ? `pm2 delete ${mcpName} ${mcpName}-tunnel && pm2 save`
      : `pm2 delete ${mcpName} && pm2 save`,
    '',
    `# 2. Remove local config, secrets, and tunnel key (inside ${ROOT_DIR}):`,
    transport === 'ssh'
      ? `rm -rf .env secrets token key/mcp_tunnel key/mcp_tunnel.pub`
      : `rm -rf .env secrets token`,
  ];
  if (transport === 'ssh') {
    const authPath = remoteAuthorizedKeysPath(vpsUser);
    cleanupLines.push(
      '',
      `# 3. On Core VPS (${vpsUser}@${vpsHost}), remove the commented key from ${authPath}:`,
      `#    Look for "# Omni-MCP reverse tunnel: ${mcpName} ... -> 127.0.0.1:${nodePort}" and delete that line + the key line below it.`,
    );
  }
  cleanupLines.push(
    '',
    `# 4. On Core VPS, remove the Nginx/Caddy site config for ${publicHost} and reload:`,
    `sudo rm -f /etc/nginx/sites-enabled/${publicHost} /etc/nginx/sites-available/${publicHost} && sudo nginx -t && sudo systemctl reload nginx`,
  );
  printCopyBlock('How to Clean Up / Reset Everything Later', cleanupLines);

  // 7. Optional PM2 start (default false to avoid disrupting running nodes)
  let pm2Available = false;
  try {
    execFileSync('pm2', ['--version'], { stdio: 'ignore' });
    pm2Available = true;
  } catch {
    pm2Available = false;
  }

  if (pm2Available) {
    const startNow = abortIfCancelled(
      await p.confirm({
        message: 'Start or reload this node with PM2 now (`pnpm pm2:up`)?',
        initialValue: false,
      }),
    );
    if (startNow) {
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of MANAGED_ENV_KEYS) delete cleanEnv[key];
      const res = spawnSync('pnpm', ['pm2:up'], { cwd: ROOT_DIR, env: cleanEnv, stdio: 'inherit' });
      if (res.status === 0) p.log.success('PM2 started and saved.');
      else p.log.warn('PM2 returned a non-zero exit code. Check `pm2 logs`.');
    }
  } else {
    p.log.info('PM2 not found. Install it with `npm i -g pm2` or run `pnpm start` directly.');
  }

  p.outro(`Done! Your MCP endpoint will be ${publicUrl}/mcp`);
}

main().catch((err) => {
  p.log.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
