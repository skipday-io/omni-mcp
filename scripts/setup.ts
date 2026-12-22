#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as p from '@clack/prompts';
import {
  type AuthConfig,
  CONFIG_FILE,
  DEFAULT_TUNNEL_KEY,
  detectLegacyFiles,
  migrateLegacyFiles,
  type NodeRole,
  type OmniConfig,
  readAuthOptional,
  readConfigOptional,
  ROOT_DIR,
  SECRETS_DIR,
  type TransportMode,
  writeAuth,
  writeConfig,
} from '../src/core/config.ts';
import {
  disconnectHubNode,
  listHubNodes,
  revokeHubNode,
} from '../src/core/nodes.ts';
import { hashPassword } from '../src/core/oauth.ts';

interface ProbedHealthNode {
  port: number;
  service: string;
  hostRole: string;
  platform: string;
}

interface ProbedPm2App {
  name: string;
  status: string;
  port: string;
}

interface ProbedRegisteredNode {
  port: number;
  name: string;
  role: string;
  host: string;
  added: string;
  fingerprint: string;
}

interface VpsProbeResult {
  ok: boolean;
  hostname: string;
  usedPorts: Set<number>;
  listeningPorts: Set<number>;
  healthNodes: ProbedHealthNode[];
  otherMcpRangePorts: number[];
  registeredNodes: ProbedRegisteredNode[];
  pm2Apps: ProbedPm2App[];
  error?: string;
}

const randB64Url = (bytes: number): string => crypto.randomBytes(bytes).toString('base64url');

function printCopyBlock(title: string, lines: string[]): void {
  console.log(`\n=== ${title} ===\n\n${lines.join('\n')}\n`);
}

function abortIfCancelled<T>(val: T): Exclude<T, symbol> {
  if (p.isCancel(val)) {
    p.cancel('Cancelled. Any unsaved changes were discarded.');
    process.exit(0);
  }
  return val as Exclude<T, symbol>;
}

function detectDefaultRole(): NodeRole {
  if (Boolean(process.env.TERMUX_VERSION) || fs.existsSync('/data/data/com.termux/files/usr')) return 'termux';
  if (process.platform === 'darwin') return 'macos';
  return 'vps';
}

function defaultPreferredPort(role: NodeRole): number {
  const map: Record<NodeRole, number> = { termux: 18081, ubuntu: 18082, vps: 18083, macos: 18084 };
  return map[role];
}

function defaultSubdomain(role: NodeRole): string {
  return `https://${role}-mcp.example.com`;
}

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return urlStr.replace(/^https?:\/\//, '').split('/')[0];
  }
}

function splitVpsTarget(vps: string): { user: string; host: string } {
  const idx = vps.indexOf('@');
  if (idx > 0) return { user: vps.slice(0, idx), host: vps.slice(idx + 1) };
  return { user: 'root', host: vps };
}

function remoteAuthorizedKeysPath(vpsUser: string): string {
  return vpsUser === 'root' ? '/root/.ssh/authorized_keys' : `/home/${vpsUser}/.ssh/authorized_keys`;
}

function formatAuthorizedKeysEntry(
  pubKey: string,
  name: string,
  role: NodeRole,
  publicHost: string,
  port: number,
  restricted: boolean,
): { commentLine: string; keyLine: string } {
  const dateStr = new Date().toISOString().slice(0, 10);
  const commentLine = `# Omni-MCP reverse tunnel: ${name} (${role}, ${publicHost}) -> 127.0.0.1:${port} [added ${dateStr}]`;
  const keyLine = restricted
    ? `restrict,port-forwarding,permitlisten="127.0.0.1:${port}",command="/bin/false" ${pubKey}`
    : pubKey;
  return { commentLine, keyLine };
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
  const findCmd =
    process.platform === 'darwin'
      ? `lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true`
      : `ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u`;
  const pidRes = spawnSync('sh', ['-c', findCmd], { encoding: 'utf8' });
  const listenerPids = new Set(
    (pidRes.stdout || '')
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );

  // Stop any PM2 app owning the listener (or its parent) first so PM2 won't respawn it.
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
          const matched =
            listenerPids.has(app.pid) ||
            Array.from(listenerPids).some((lp) => ppidByPid.get(lp) === app.pid);
          if (matched) spawnSync('pm2', ['stop', app.name], { stdio: 'ignore' });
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
  return spawnSync('sh', ['-c', cmd], { encoding: 'utf8' }).status === 0;
}

/** Atomically revoke any managed Omni-MCP tunnel key bound to a port on Core VPS and kill active listener. */
function revokeVpsPortKey(vpsTarget: string, vpsPort: number, port: number): boolean {
  const remoteScript = `
set -euo pipefail
if [ -f ~/.ssh/authorized_keys ] && command -v python3 >/dev/null 2>&1; then
  python3 - <<'PY'
import os, re
p = os.path.expanduser("~/.ssh/authorized_keys")
target = 'permitlisten="127.0.0.1:${port}"'
with open(p, "r") as f:
    lines = f.read().splitlines()
remove = set()
for i, line in enumerate(lines):
    s = line.strip()
    if s and not s.startswith("#") and target in s and re.search(r"\\brestrict\\b", s) and re.search(r"\\bport-forwarding\\b", s):
        remove.add(i)
        if i > 0 and lines[i - 1].strip().startswith("# Omni-MCP reverse tunnel:"):
            remove.add(i - 1)
if remove:
    out = [l for i, l in enumerate(lines) if i not in remove]
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        f.write("\\n".join(out).rstrip("\\n") + "\\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
    print(f"revoked:{len(remove)}")
PY
fi
pids=$(ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u || true)
if [ -n "$pids" ]; then
  kill -TERM $pids 2>/dev/null || true
  sleep 1
  rem=$(ss -tlnp 2>/dev/null | awk '/:${port}[[:space:]]/ {print $0}' | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | sort -u || true)
  [ -n "$rem" ] && kill -KILL $rem 2>/dev/null || true
elif command -v fuser >/dev/null 2>&1; then
  fuser -k ${port}/tcp 2>/dev/null || true
fi
`;

  p.log.info(`Stopping process & revoking any stale tunnel key for port ${port} on Core VPS (${vpsTarget})...`);
  const res = spawnSync(
    'ssh',
    ['-p', String(vpsPort), '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', vpsTarget, 'bash', '-s'],
    { input: remoteScript, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8' },
  );
  return res.status === 0;
}

function pickSuggestedFreePort(preferred: number, blockedPorts: Set<number>): number {
  if (!blockedPorts.has(preferred)) return preferred;
  for (let pt = 18081; pt <= 18199; pt++) if (!blockedPorts.has(pt)) return pt;
  for (let pt = 18200; pt <= 60000; pt++) if (!blockedPorts.has(pt)) return pt;
  return preferred;
}

function probeCoreVps(vpsTarget: string, vpsPort: number): VpsProbeResult {
  const remoteScript = [
    'echo "___OMNI_PROBE_START___"',
    'echo "HOST=$(hostname 2>/dev/null || echo unknown)"',
    `PORTS=$( (ss -tln 2>/dev/null || netstat -tln 2>/dev/null || true) | awk '{print $4}' | sed -n 's/.*:\\([0-9][0-9]*\\)$/\\1/p' | sort -nu )`,
    `echo "ALL_PORTS=$(echo "$PORTS" | tr '\\n' ',' | sed 's/,$//')"`,
    'for pt in $PORTS; do',
    '  if { [ "$pt" -ge 8080 ] && [ "$pt" -le 8099 ]; } || { [ "$pt" -ge 18080 ] && [ "$pt" -le 18199 ]; }; then',
    `    h=$(curl -fsS --max-time 2 "http://127.0.0.1:\${pt}/health" 2>/dev/null | tr '\\n' ' ' || true)`,
    '    if [ -n "$h" ]; then echo "HEALTH|${pt}|${h}"; else echo "LISTEN|${pt}"; fi',
    '  fi',
    'done',
    'if [ -f ~/.ssh/authorized_keys ]; then',
    '  if command -v python3 >/dev/null 2>&1; then',
    `    python3 - <<'PY'`,
    `import base64, hashlib, os, re`,
    `p = os.path.expanduser("~/.ssh/authorized_keys")`,
    `cre = re.compile(r"^#\\s*Omni-MCP reverse tunnel:\\s*([^\\s(]+)(?:\\s*\\(([^,)]+)(?:,\\s*([^)]+))?\\))?\\s*->\\s*127\\.0\\.0\\.1:(\\d+)(?:\\s*\\[added\\s+([^\\]]+)\\])?")`,
    `pre = re.compile(r'permitlisten="127\\.0\\.0\\.1:(\\d+)"')`,
    `kre = re.compile(r'\\b(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\\.com|sk-ecdsa-sha2-nistp256@openssh\\.com)\\s+([A-Za-z0-9+/=]+)(?:\\s+(.*))?$')`,
    `lines = open(p, "r").read().splitlines()`,
    `for i, line in enumerate(lines):`,
    `    s = line.strip()`,
    `    if not s or s.startswith("#"): continue`,
    `    pm = pre.search(s)`,
    `    if not pm or not re.search(r"\\brestrict\\b", s) or not re.search(r"\\bport-forwarding\\b", s): continue`,
    `    km = kre.search(s)`,
    `    if not km: continue`,
    `    port, blob, kcomment = pm.group(1), km.group(2), (km.group(3) or "").strip()`,
    `    name, role, host, added = (kcomment.split("@")[0] if kcomment else f"port-{port}"), "unknown", "", ""`,
    `    if i > 0:`,
    `        cm = cre.match(lines[i - 1].strip())`,
    `        if cm:`,
    `            name, role, host, added = cm.group(1), (cm.group(2) or "unknown").strip(), (cm.group(3) or "").strip(), (cm.group(5) or "").strip()`,
    `    try:`,
    `        fp = "SHA256:" + base64.b64encode(hashlib.sha256(base64.b64decode(blob)).digest()).decode().rstrip("=")[:12]`,
    `    except Exception:`,
    `        fp = "SHA256:" + blob[:12]`,
    `    print("|".join(["REG", port, name, role, host, added, fp]))`,
    `PY`,
    '  else',
    `    awk '/^# Omni-MCP reverse tunnel:/{c=$0; next} /restrict/ && /port-forwarding/ && /permitlisten="127\\.0\\.0\\.1:[0-9]+"/{match($0, /permitlisten="127\\.0\\.0\\.1:([0-9]+)"/, a); if (a[1]!="") print "REG|"a[1]"|registered|unknown|||"; c=""}' ~/.ssh/authorized_keys 2>/dev/null || true`,
    '  fi',
    'fi',
    'if command -v pm2 >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then',
    `  pm2 jlist 2>/dev/null | node -e 'try{const a=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const x of a){const n=x.name||"";if(/mcp|omni/i.test(n)){const e=x.pm2_env||{};console.log(["PM2",n,e.status||"",e.PORT||""].join("|"));}}}catch{}' 2>/dev/null || true`,
    'fi',
    'echo "___OMNI_PROBE_END___"',
  ].join('\n');

  p.log.info(`Probing ${vpsTarget} (port ${vpsPort}) for running & registered MCP nodes...`);
  const res = spawnSync(
    'ssh',
    ['-p', String(vpsPort), '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', vpsTarget, 'sh', '-s'],
    { input: remoteScript, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8' },
  );

  if (res.status !== 0) {
    return {
      ok: false,
      hostname: '',
      usedPorts: new Set(),
      listeningPorts: new Set(),
      healthNodes: [],
      otherMcpRangePorts: [],
      registeredNodes: [],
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
  const listeningPorts = new Set<number>();
  const healthNodes: ProbedHealthNode[] = [];
  const otherMcpRangePorts: number[] = [];
  const registeredNodes: ProbedRegisteredNode[] = [];
  const pm2Apps: ProbedPm2App[] = [];
  let hostname = vpsTarget;

  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('HOST=')) {
      hostname = line.slice(5).trim() || vpsTarget;
    } else if (line.startsWith('ALL_PORTS=')) {
      for (const tok of line.slice(10).split(',')) {
        const n = Number(tok.trim());
        if (Number.isInteger(n) && n > 0) {
          usedPorts.add(n);
          listeningPorts.add(n);
        }
      }
    } else if (line.startsWith('HEALTH|')) {
      const parts = line.split('|');
      const port = Number(parts[1]);
      try {
        const parsed = JSON.parse(parts.slice(2).join('|')) as {
          service?: string;
          host_role?: string;
          platform?: string;
        };
        healthNodes.push({
          port,
          service: parsed.service || 'omni-mcp',
          hostRole: parsed.host_role || 'unknown',
          platform: parsed.platform || 'unknown',
        });
      } catch {
        otherMcpRangePorts.push(port);
      }
    } else if (line.startsWith('LISTEN|')) {
      const port = Number(line.slice(7));
      if (Number.isInteger(port) && port > 0) otherMcpRangePorts.push(port);
    } else if (line.startsWith('REG|')) {
      const [, portStr, name, role, host, added, fingerprint] = line.split('|');
      const port = Number(portStr);
      if (Number.isInteger(port) && port > 0) {
        usedPorts.add(port);
        registeredNodes.push({
          port,
          name: name || `port-${port}`,
          role: role || 'unknown',
          host: host || '',
          added: added || '',
          fingerprint: fingerprint || '',
        });
      }
    } else if (line.startsWith('PM2|')) {
      const [, name, status, port] = line.split('|');
      pm2Apps.push({ name: name || 'unknown', status: status || 'unknown', port: port || '' });
    }
  }

  return { ok: true, hostname, usedPorts, listeningPorts, healthNodes, otherMcpRangePorts, registeredNodes, pm2Apps };
}

function generateSshKey(keyPath: string, comment: string): string {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const res = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath], {
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`ssh-keygen failed: ${res.stderr || res.stdout || 'unknown error'}`);
  }
  fs.chmodSync(keyPath, 0o600);
  if (fs.existsSync(`${keyPath}.pub`)) fs.chmodSync(`${keyPath}.pub`, 0o644);
  return fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
}

/** Replace/deduplicate any managed Omni-MCP entry matching keyBlob, node name, or permitlisten port, or append. */
function installOrUpdateKeyOnVps(
  pubKey: string,
  vpsTarget: string,
  vpsPort: number,
  name: string,
  role: NodeRole,
  publicHost: string,
  port: number,
  restricted: boolean,
): boolean {
  const { user } = splitVpsTarget(vpsTarget);
  const remotePath = remoteAuthorizedKeysPath(user);
  const { commentLine, keyLine } = formatAuthorizedKeysEntry(pubKey, name, role, publicHost, port, restricted);
  const keyBlob = pubKey.split(/\s+/)[1] || pubKey;

  const remoteScript = `
set -euo pipefail
mkdir -p ~/.ssh && chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
python3 - <<'PY'
import os, re
p = os.path.expanduser("~/.ssh/authorized_keys")
blob = ${JSON.stringify(keyBlob)}
node_name = ${JSON.stringify(name)}
target_permit = 'permitlisten="127.0.0.1:${port}"'
comment = ${JSON.stringify(commentLine)}
new_line = ${JSON.stringify(keyLine)}
name_comment_prefix = f"# Omni-MCP reverse tunnel: {node_name} "
with open(p, "r") as f:
    lines = f.read().splitlines()
remove = set()
replaced = 0
for i, line in enumerate(lines):
    s = line.strip()
    if not s or s.startswith("#"):
        continue
    is_managed = bool(re.search(r"\\brestrict\\b", s) and re.search(r"\\bport-forwarding\\b", s) and re.search(r'permitlisten="127\\.0\\.0\\.1:\\d+"', s))
    if not is_managed:
        continue
    prev_is_same_name = i > 0 and lines[i - 1].strip().startswith(name_comment_prefix)
    if blob in s or target_permit in s or prev_is_same_name:
        remove.add(i)
        if i > 0 and lines[i - 1].strip().startswith("# Omni-MCP reverse tunnel:"):
            remove.add(i - 1)
        replaced += 1
out = [l for i, l in enumerate(lines) if i not in remove]
while out and out[-1].strip() == "":
    out.pop()
if out:
    out.append("")
out.extend([comment, new_line])
tmp = p + ".tmp"
with open(tmp, "w") as f:
    f.write("\\n".join(out) + "\\n")
os.chmod(tmp, 0o600)
os.replace(tmp, p)
print("updated" if replaced else "appended")
PY
`;

  printCopyBlock('VPS authorized_keys Update Preview', [
    `Target VPS : ${vpsTarget} (SSH port ${vpsPort})`,
    `Target file: ${remotePath} (replaces matching key/name/port in-place; never touches personal keys)`,
    '',
    commentLine,
    keyLine,
  ]);

  const res = spawnSync(
    'ssh',
    ['-p', String(vpsPort), '-o', 'StrictHostKeyChecking=accept-new', vpsTarget, 'bash', '-s'],
    { input: remoteScript, stdio: ['pipe', 'inherit', 'inherit'], encoding: 'utf8' },
  );
  return res.status === 0;
}

function formatNginxSnippet(domain: string, port: number): string {
  return [
    `server {`,
    `    listen 443 ssl http2;`,
    `    server_name ${domain};`,
    ``,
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
    `        proxy_set_header Connection "";`,
    `        proxy_buffering off;`,
    `        proxy_cache off;`,
    `        proxy_read_timeout 86400;`,
    `        proxy_send_timeout 86400;`,
    `    }`,
    `}`,
  ].join('\n');
}

function formatCaddySnippet(domain: string, port: number): string {
  return [`${domain} {`, `    reverse_proxy 127.0.0.1:${port} {`, `        flush_interval -1`, `    }`, `}`].join('\n');
}

function printSnippets(cfg: OmniConfig): void {
  const publicHost = extractHost(cfg.publicUrl);
  printCopyBlock(`Reverse Proxy Config for ${publicHost}`, [
    `# Nginx (/etc/nginx/sites-available/${publicHost})`,
    formatNginxSnippet(publicHost, cfg.port),
    '',
    '# Or Caddy (/etc/caddy/Caddyfile)',
    formatCaddySnippet(publicHost, cfg.port),
  ]);

  const cleanupLines = [
    `# 1. Stop, delete PM2 apps, and free port ${cfg.port}:`,
    `pnpm down`,
    '',
    `# 2. Remove local secrets (inside ${ROOT_DIR}):`,
    `rm -rf secrets`,
  ];
  if (cfg.tunnel.enabled && cfg.tunnel.vps) {
    const { user } = splitVpsTarget(cfg.tunnel.vps);
    cleanupLines.push(
      '',
      `# 3. On Core VPS (${cfg.tunnel.vps}), remove the commented key from ${remoteAuthorizedKeysPath(user)}:`,
      `#    Look for "# Omni-MCP reverse tunnel: ${cfg.name} ... -> 127.0.0.1:${cfg.port}".`,
    );
  }
  printCopyBlock('Cleanup / Uninstall', cleanupLines);
}

function printConfigSummary(cfg: OmniConfig, auth: AuthConfig | null): void {
  const tunnelLine = cfg.tunnel.enabled
    ? `SSH reverse (${cfg.tunnel.vps}:${cfg.tunnel.vpsPort} · ${cfg.tunnel.remoteBind} -> ${cfg.tunnel.localTarget})`
    : 'Direct HTTP/HTTPS (no SSH tunnel)';
  const keyRel = path.relative(ROOT_DIR, cfg.tunnel.keyFile) || cfg.tunnel.keyFile;
  p.note(
    [
      `Name       : ${cfg.name} (${cfg.role})`,
      `Public URL : ${cfg.publicUrl}`,
      `Listen     : http://${cfg.host}:${cfg.port}`,
      `Tunnel     : ${tunnelLine}`,
      ...(cfg.tunnel.enabled ? [`Tunnel Key : ${keyRel} (${fs.existsSync(cfg.tunnel.keyFile) ? 'present' : 'missing'})`] : []),
      `Auth       : ${auth ? 'secrets/auth.json configured' : 'MISSING — generate credentials'}`,
      `Config     : ${path.relative(ROOT_DIR, CONFIG_FILE) || CONFIG_FILE}`,
    ].join('\n'),
    'Current Omni-MCP Configuration',
  );
}

// ---- Reusable interactive prompts (DRY) ----

async function promptRole(initial: NodeRole): Promise<NodeRole> {
  return abortIfCancelled(
    await p.select<NodeRole>({
      message: 'Node role:',
      initialValue: initial,
      options: [
        { value: 'vps', label: 'VPS (Core Hub Node)', hint: 'Public server; other nodes tunnel here' },
        { value: 'termux', label: 'Termux (Android)', hint: 'Phone spoke node + Termux:API tools' },
        { value: 'macos', label: 'macOS', hint: 'Mac spoke node + AppleScript/Homebrew tools' },
        { value: 'ubuntu', label: 'Ubuntu / Linux', hint: 'Desktop or LAN server spoke node' },
      ],
    }),
  );
}

async function promptName(initial: string): Promise<string> {
  return abortIfCancelled(
    await p.text({
      message: 'Node service name:',
      initialValue: initial,
      validate: (v) => (!v?.trim() ? 'Service name is required' : undefined),
    }),
  ).trim();
}

async function promptPublicUrl(role: NodeRole, initial: string): Promise<string> {
  return abortIfCancelled(
    await p.text({
      message: 'Public HTTPS URL for this node:',
      placeholder: defaultSubdomain(role),
      initialValue: initial,
      validate: (v) => {
        if (!v?.trim()) return 'Public URL is required for OAuth metadata';
        try {
          const u = new URL(v.trim());
          if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
            return 'Use https:// for public domains (http:// is only for localhost)';
          }
        } catch {
          return 'Enter a valid URL like https://macos-mcp.example.com';
        }
      },
    }),
  )
    .trim()
    .replace(/\/+$/, '');
}

async function promptPort(opts: {
  role: NodeRole;
  preferredPort: number;
  vps?: { target: string; port: number };
}): Promise<number> {
  const localUsedPorts = probeLocalUsedPorts();
  const combinedUsed = new Set<number>(localUsedPorts);
  let probeResult: VpsProbeResult | null = null;

  if (opts.vps) {
    const shouldProbe = abortIfCancelled(
      await p.confirm({
        message: `Inspect ${opts.vps.target} now to check running MCP nodes and find a free port?`,
        initialValue: true,
      }),
    );
    if (shouldProbe) {
      probeResult = probeCoreVps(opts.vps.target, opts.vps.port);
      if (probeResult.ok) {
        for (const pt of probeResult.usedPorts) combinedUsed.add(pt);
        const lines: string[] = [`Host: ${probeResult.hostname}`];
        if (probeResult.healthNodes.length > 0) {
          lines.push('', 'Active MCP endpoints on VPS:');
          for (const h of probeResult.healthNodes) {
            lines.push(`  • 127.0.0.1:${h.port}  ${h.service} (${h.hostRole}/${h.platform})`);
          }
        }
        if (probeResult.pm2Apps.length > 0) {
          lines.push('', 'PM2 MCP processes on VPS:');
          for (const a of probeResult.pm2Apps) {
            lines.push(`  • ${a.name} (${a.status}${a.port ? ` · port ${a.port}` : ''})`);
          }
        }
        const offlineRegs = probeResult.registeredNodes.filter(
          (r) => !probeResult!.listeningPorts.has(r.port),
        );
        if (offlineRegs.length > 0) {
          lines.push('', 'Offline registered clients (ports reserved in authorized_keys):');
          for (const r of offlineRegs) {
            const meta = [r.role, r.host, r.added ? `added ${r.added}` : '', r.fingerprint].filter(Boolean).join(', ');
            lines.push(`  • 127.0.0.1:${r.port}  ${r.name} (${meta})`);
          }
        }
        const regPortCounts = new Map<number, number>();
        const regNameCounts = new Map<string, number>();
        for (const r of probeResult.registeredNodes) {
          regPortCounts.set(r.port, (regPortCounts.get(r.port) || 0) + 1);
          regNameCounts.set(r.name, (regNameCounts.get(r.name) || 0) + 1);
        }
        const dupPorts = Array.from(regPortCounts.entries()).filter(([, c]) => c > 1).map(([pt]) => pt);
        const dupNames = Array.from(regNameCounts.entries()).filter(([, c]) => c > 1).map(([n]) => n);
        if (dupPorts.length > 0 || dupNames.length > 0) {
          lines.push(
            '',
            `Warnings: ${[dupPorts.length ? `duplicate port(s): ${dupPorts.join(', ')}` : '', dupNames.length ? `duplicate name(s): ${dupNames.join(', ')}` : ''].filter(Boolean).join(' · ')}`,
          );
        }
        if (probeResult.otherMcpRangePorts.length > 0) {
          lines.push('', `Other occupied ports in MCP range: ${probeResult.otherMcpRangePorts.join(', ')}`);
        }
        p.note(lines.join('\n'), 'Core VPS Inspection Results');
      } else {
        p.log.warn(`Could not probe ${opts.vps.target} (${probeResult.error}). Checking local ports only.`);
      }
    }
  }

  const suggested = pickSuggestedFreePort(opts.preferredPort, combinedUsed);

  while (true) {
    const chosen = abortIfCancelled(
      await p.text({
        message: opts.vps
          ? `Unified port (used on BOTH this ${opts.role} device and Core VPS):`
          : `Local listen port on this ${opts.role} machine:`,
        initialValue: String(suggested),
        validate: (v) => {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 1024 || n > 65535) return 'Enter a valid port (1024–65535)';
        },
      }),
    ).trim();

    const n = Number(chosen);
    const usedOnVps = Boolean(probeResult?.ok && probeResult.usedPorts.has(n));
    const usedLocally = localUsedPorts.has(n);

    if (!usedOnVps && !usedLocally) return n;

    const reasons: string[] = [];
    if (usedOnVps) {
      const node = probeResult?.healthNodes.find((h) => h.port === n);
      const reg = probeResult?.registeredNodes.find((r) => r.port === n);
      const isListeningOnVps = Boolean(probeResult?.listeningPorts.has(n));
      if (node) {
        reasons.push(`Core VPS: ${node.service} (${node.hostRole}/${node.platform})`);
      } else if (reg && !isListeningOnVps) {
        reasons.push(
          `Core VPS: reserved in authorized_keys by offline node ${reg.name}${reg.added ? ` (added ${reg.added})` : ''}`,
        );
      } else {
        reasons.push(`Core VPS: another process is listening on ${n}`);
      }
    }
    if (usedLocally) reasons.push(`Local (${opts.role}): a process is already listening on ${n}`);
    p.log.warn(`Port ${n} is currently in use:\n  • ${reasons.join('\n  • ')}`);

    const offlineReg = usedOnVps && probeResult && !probeResult.listeningPorts.has(n)
      ? probeResult.registeredNodes.find((r) => r.port === n)
      : undefined;

    const action = abortIfCancelled(
      await p.select<'pick_other' | 'kill_and_reuse' | 'keep_anyway'>({
        message: `Port ${n} is occupied. What would you like to do?`,
        options: [
          { value: 'pick_other', label: `Pick another free port (e.g. ${suggested})` },
          {
            value: 'kill_and_reuse',
            label: offlineReg
              ? `Revoke stale key for ${offlineReg.name} on VPS and reuse port ${n}`
              : `Stop/kill the process on port ${n} and reuse it`,
          },
          { value: 'keep_anyway', label: `Keep port ${n} (restart will replace it)` },
        ],
      }),
    );

    if (action === 'pick_other') continue;
    if (action === 'kill_and_reuse') {
      const confirmed = abortIfCancelled(
        await p.confirm({
          message: offlineReg
            ? `Remove managed tunnel key for ${offlineReg.name} (port ${n}) from VPS authorized_keys?`
            : `Stop/kill the process holding port ${n}?`,
          initialValue: false,
        }),
      );
      if (!confirmed) continue;
      if (usedLocally) {
        killLocalPort(n);
        localUsedPorts.delete(n);
        p.log.success(`Stopped local process on port ${n}.`);
      }
      if (usedOnVps && opts.vps) {
        if (revokeVpsPortKey(opts.vps.target, opts.vps.port, n)) {
          probeResult?.usedPorts.delete(n);
          p.log.success(`Cleared port ${n} (and any stale managed key) on Core VPS.`);
        } else {
          p.log.warn(`Could not clear port ${n} on Core VPS automatically.`);
        }
      }
    }
    return n;
  }
}

async function promptTunnelTarget(initialVps: string, initialVpsPort: number): Promise<{ vps: string; vpsPort: number }> {
  const prev = splitVpsTarget(initialVps);
  const host = abortIfCancelled(
    await p.text({
      message: 'Core VPS IP address or hostname:',
      placeholder: '203.0.113.10',
      initialValue: prev.host,
      validate: (v) => (!v?.trim() ? 'VPS IP or hostname is required' : undefined),
    }),
  ).trim();
  const portStr = abortIfCancelled(
    await p.text({
      message: 'Core VPS SSH port:',
      initialValue: String(initialVpsPort || 22),
      validate: (v) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 65535) return 'Enter a valid SSH port (1–65535)';
      },
    }),
  ).trim();
  const user = abortIfCancelled(
    await p.text({
      message: 'Core VPS SSH username:',
      initialValue: prev.user || 'root',
      validate: (v) => (!v?.trim() ? 'SSH username is required' : undefined),
    }),
  ).trim();
  return { vps: `${user}@${host}`, vpsPort: Number(portStr) };
}

async function configureSshKey(cfg: OmniConfig): Promise<void> {
  const keyPath = cfg.tunnel.keyFile || DEFAULT_TUNNEL_KEY;
  const keyExists = fs.existsSync(keyPath);
  const relKey = path.relative(ROOT_DIR, keyPath) || keyPath;
  const { user } = splitVpsTarget(cfg.tunnel.vps);
  const authPath = remoteAuthorizedKeysPath(user);
  const publicHost = extractHost(cfg.publicUrl);

  const choice = abortIfCancelled(
    await p.select<'keep_existing' | 'save_and_install' | 'save_local_only' | 'skip'>({
      message: keyExists
        ? `Tunnel key exists at ${relKey}. What would you like to do?`
        : `Create dedicated tunnel key (${relKey}) for PM2 auto-reconnect?`,
      options: [
        ...(keyExists ? [{ value: 'keep_existing' as const, label: 'Keep existing key (optionally sync permitlisten port on VPS)' }] : []),
        { value: 'save_and_install', label: `${keyExists ? 'Regenerate key' : 'Generate key'} & update VPS ${authPath}` },
        { value: 'save_local_only', label: `${keyExists ? 'Regenerate key' : 'Generate key'} locally only` },
        { value: 'skip', label: 'Skip key setup for now' },
      ],
    }),
  );

  let pubKey = '';
  let installed = false;

  if (choice === 'keep_existing') {
    if (fs.existsSync(`${keyPath}.pub`)) pubKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
    if (pubKey && cfg.tunnel.vps) {
      const syncNow = abortIfCancelled(
        await p.confirm({
          message: `Update/verify ${authPath} on ${cfg.tunnel.vps} for port ${cfg.port}?`,
          initialValue: false,
        }),
      );
      if (syncNow) {
        const restrict = abortIfCancelled(
          await p.confirm({ message: `Restrict key to 127.0.0.1:${cfg.port} only? (Recommended)`, initialValue: true }),
        );
        installed = installOrUpdateKeyOnVps(pubKey, cfg.tunnel.vps, cfg.tunnel.vpsPort, cfg.name, cfg.role, publicHost, cfg.port, restrict);
        if (installed) p.log.success(`Updated ${authPath} on ${cfg.tunnel.vps}.`);
        else p.log.warn(`Could not update ${authPath} automatically.`);
      }
    }
  } else if (choice === 'save_and_install' || choice === 'save_local_only') {
    if (keyExists) {
      fs.rmSync(keyPath, { force: true });
      fs.rmSync(`${keyPath}.pub`, { force: true });
    }
    const spin = p.spinner();
    spin.start(`Generating ed25519 key at ${relKey}...`);
    pubKey = generateSshKey(keyPath, `${cfg.name}@${os.hostname()}`);
    spin.stop(`Saved ${relKey} (0600) and ${relKey}.pub (0644)`);

    if (choice === 'save_and_install' && cfg.tunnel.vps) {
      const restrict = abortIfCancelled(
        await p.confirm({ message: `Restrict key to 127.0.0.1:${cfg.port} only? (Recommended)`, initialValue: true }),
      );
      installed = installOrUpdateKeyOnVps(pubKey, cfg.tunnel.vps, cfg.tunnel.vpsPort, cfg.name, cfg.role, publicHost, cfg.port, restrict);
      if (installed) p.log.success(`Updated ${authPath} on ${cfg.tunnel.vps}.`);
      else p.log.warn(`Could not update ${authPath} automatically. Copy the lines below manually.`);
    }
  }

  if (pubKey && !installed && choice !== 'keep_existing') {
    const { commentLine, keyLine } = formatAuthorizedKeysEntry(pubKey, cfg.name, cfg.role, publicHost, cfg.port, true);
    printCopyBlock(`Core VPS authorized_keys Entry (${authPath})`, [commentLine, keyLine]);
  }
}

async function promptCredentials(): Promise<AuthConfig> {
  const pwMode = abortIfCancelled(
    await p.select<'custom' | 'generate'>({
      message: 'MCP OAuth login password:',
      options: [
        { value: 'custom', label: 'Enter my own password (16+ chars)' },
        { value: 'generate', label: 'Generate a strong random password' },
      ],
    }),
  );

  let password = '';
  let generatedPassword = '';
  if (pwMode === 'custom') {
    password = abortIfCancelled(
      await p.password({
        message: 'Enter MCP password (16+ chars):',
        validate: (v) => (!v || v.length < 16 ? 'Password must be at least 16 characters' : undefined),
      }),
    );
    abortIfCancelled(
      await p.password({
        message: 'Confirm MCP password:',
        validate: (v) => (v !== password ? 'Passwords do not match' : undefined),
      }),
    );
  } else {
    password = randB64Url(18);
    generatedPassword = password;
  }

  const auth: AuthConfig = {
    clientId: `omni_${randB64Url(12)}`,
    clientSecret: randB64Url(32),
    passwordHash: hashPassword(password),
    bearerToken: randB64Url(32),
  };
  writeAuth(auth);
  p.log.success(`Saved ${path.relative(ROOT_DIR, path.join(SECRETS_DIR, 'auth.json'))} (mode 0600)`);

  printCopyBlock('Generated Credentials (save now)', [
    ...(generatedPassword ? ['MCP OAuth Password (browser login):', generatedPassword, ''] : []),
    'Static Bearer Token (Authorization: Bearer <token>):',
    auth.bearerToken,
  ]);
  return auth;
}

function pm2Available(): boolean {
  try {
    execFileSync('pm2', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function restartPm2(oldName: string | undefined, newName: string): void {
  const stopArgs = [path.join(ROOT_DIR, 'scripts', 'stop.sh')];
  if (oldName && oldName !== newName) {
    stopArgs.push('--delete', '--extra-app', oldName, '--extra-app', `${oldName}-tunnel`);
  }
  spawnSync('bash', stopArgs, { cwd: ROOT_DIR, stdio: 'inherit' });
  const res = spawnSync('pnpm', ['pm2:up'], { cwd: ROOT_DIR, stdio: 'inherit' });
  if (res.status === 0) p.log.success('PM2 restarted cleanly with updated secrets/config.json.');
  else p.log.warn('PM2 returned a non-zero exit code. Check `pm2 logs`.');
}

async function runFullWizard(existing: OmniConfig | null): Promise<{ cfg: OmniConfig; changed: boolean }> {
  const role = await promptRole(existing?.role || detectDefaultRole());
  const name = await promptName(existing?.name || `omni-mcp-${role}`);
  const publicUrl = await promptPublicUrl(role, existing?.publicUrl || '');

  let mode: TransportMode = 'http';
  let vps = existing?.tunnel.vps || '';
  let vpsPort = existing?.tunnel.vpsPort || 22;

  if (role !== 'vps') {
    mode = abortIfCancelled(
      await p.select<TransportMode>({
        message: 'How will this spoke node connect to your Core VPS?',
        initialValue: existing?.tunnel.mode || 'ssh',
        options: [
          { value: 'ssh', label: 'SSH Reverse Tunnel to Core VPS (recommended)' },
          { value: 'http', label: 'Direct HTTP / HTTPS (no SSH tunnel)' },
        ],
      }),
    );
  }

  if (mode === 'ssh') {
    const t = await promptTunnelTarget(vps, vpsPort);
    vps = t.vps;
    vpsPort = t.vpsPort;
  }

  const port = await promptPort({
    role,
    preferredPort: existing?.port || defaultPreferredPort(role),
    vps: mode === 'ssh' ? { target: vps, port: vpsPort } : undefined,
  });

  const cfg: OmniConfig = {
    name,
    role,
    host: existing?.host || '127.0.0.1',
    port,
    publicUrl,
    tunnel: {
      enabled: mode === 'ssh',
      mode,
      vps: mode === 'ssh' ? vps : '',
      vpsPort,
      remoteBind: `127.0.0.1:${port}`,
      localTarget: `127.0.0.1:${port}`,
      keyFile: existing?.tunnel.keyFile || DEFAULT_TUNNEL_KEY,
    },
  };

  if (mode === 'ssh') {
    await configureSshKey(cfg);
  }

  const existingAuth = readAuthOptional();
  if (!existingAuth) {
    await promptCredentials();
  } else {
    const rotate = abortIfCancelled(
      await p.confirm({
        message: 'Existing credentials found in secrets/auth.json. Replace password & bearer token?',
        initialValue: false,
      }),
    );
    if (rotate) await promptCredentials();
  }

  writeConfig(cfg);
  p.log.success('Saved secrets/config.json (mode 0600)');
  printSnippets(cfg);
  return { cfg, changed: true };
}

async function manageClientNodes(): Promise<void> {
  while (true) {
    const report = await listHubNodes();
    const lines = report.nodes.map((n) => {
      const warn = n.warnings?.length ? ` [WARN: ${n.warnings.join(', ')}]` : '';
      const meta = [n.kind, n.role, n.host, n.added ? `added ${n.added}` : '', n.fingerprint].filter(Boolean).join(' · ');
      return `  • [${n.status.toUpperCase()}] :${n.port}  ${n.name} (${meta})${warn}`;
    });
    p.note(
      [
        `authorized_keys: ${report.authorizedKeysPath}`,
        `Total: ${report.summary.total}  Online: ${report.summary.online}  Tunnel-only: ${report.summary.tunnel_only}  Offline: ${report.summary.offline}`,
        '',
        ...(lines.length ? lines : ['  (no registered or connected nodes found)']),
      ].join('\n'),
      'Client Nodes',
    );

    const manageable = report.nodes.filter((n) => n.kind !== 'local');
    if (manageable.length === 0) return;

    const picked = abortIfCancelled(
      await p.select<string>({
        message: 'Select a client node to manage (or Back):',
        options: [
          ...manageable.map((n) => ({
            value: `${n.port}:${n.fingerprint || n.name}`,
            label: `[${n.status}] ${n.name} (:${n.port})`,
            hint: n.warnings?.length ? n.warnings.join(', ') : n.fingerprint || n.kind,
          })),
          { value: '__back__', label: 'Back' },
        ],
      }),
    );
    if (picked === '__back__') return;

    const target = manageable.find((n) => `${n.port}:${n.fingerprint || n.name}` === picked);
    if (!target) continue;

    const action = abortIfCancelled(
      await p.select<'revoke' | 'disconnect' | 'back'>({
        message: `Action for ${target.name} (:${target.port}):`,
        options: [
          ...(target.kind === 'tunnel' ? [{ value: 'revoke' as const, label: 'Revoke key & disconnect (removes from authorized_keys)' }] : []),
          ...(target.status !== 'offline' ? [{ value: 'disconnect' as const, label: 'Disconnect active tunnel only (keep key)' }] : []),
          { value: 'back', label: 'Back' },
        ],
      }),
    );
    if (action === 'back') continue;

    const ok = abortIfCancelled(
      await p.confirm({
        message:
          action === 'revoke'
            ? `Permanently remove managed key for ${target.name} (:${target.port}) and kill its tunnel?`
            : `Disconnect active sshd tunnel for ${target.name} (:${target.port})?`,
        initialValue: false,
      }),
    );
    if (!ok) continue;

    const selector = target.fingerprint ? { fingerprint: target.fingerprint } : { port: target.port };
    const res =
      action === 'revoke'
        ? await revokeHubNode(selector, { confirmed: true })
        : await disconnectHubNode(selector, { confirmed: true });

    if (res.ok) {
      p.log.success(`${action === 'revoke' ? 'Revoked' : 'Disconnected'} ${target.name} (:${target.port}).`);
      const nginxRefs = Array.isArray(res.nginxRefs) ? (res.nginxRefs as string[]) : [];
      if (nginxRefs.length > 0) {
        p.log.warn(`Reminder: Nginx still references port ${target.port} in: ${nginxRefs.join(', ')}`);
      }
    } else {
      p.log.warn(String(res.error || 'Operation failed.'));
    }
  }
}

async function runSettingsEditor(initial: OmniConfig): Promise<{ cfg: OmniConfig; changed: boolean }> {
  let cfg: OmniConfig = { ...initial, tunnel: { ...initial.tunnel } };
  let changed = false;

  while (true) {
    printConfigSummary(cfg, readAuthOptional());
    const choice = abortIfCancelled(
      await p.select<'port' | 'publicUrl' | 'identity' | 'tunnel' | 'auth' | 'nodes' | 'snippets' | 'done'>({
        message: 'Which setting would you like to edit?',
        options: [
          { value: 'port', label: `Port (${cfg.port})` },
          { value: 'publicUrl', label: `Public domain / URL (${cfg.publicUrl})` },
          { value: 'identity', label: `Name & role (${cfg.name} · ${cfg.role})` },
          {
            value: 'tunnel',
            label: cfg.tunnel.enabled ? `Tunnel (${cfg.tunnel.vps}:${cfg.tunnel.vpsPort})` : 'Tunnel (disabled)',
          },
          { value: 'auth', label: 'Rotate password & bearer token (secrets/auth.json)' },
          ...(cfg.role === 'vps' ? [{ value: 'nodes' as const, label: 'Manage connected & registered client nodes' }] : []),
          { value: 'snippets', label: 'Show Nginx / Caddy / cleanup snippets' },
          { value: 'done', label: changed ? 'Save & continue' : 'Done' },
        ],
      }),
    );

    if (choice === 'done') break;
    if (choice === 'nodes') {
      await manageClientNodes();
      continue;
    }
    if (choice === 'snippets') {
      printSnippets(cfg);
      continue;
    }

    if (choice === 'port') {
      const oldPort = cfg.port;
      const newPort = await promptPort({
        role: cfg.role,
        preferredPort: cfg.port,
        vps: cfg.tunnel.enabled && cfg.tunnel.vps ? { target: cfg.tunnel.vps, port: cfg.tunnel.vpsPort } : undefined,
      });
      if (newPort !== oldPort) {
        cfg.port = newPort;
        cfg.tunnel.remoteBind = `127.0.0.1:${newPort}`;
        cfg.tunnel.localTarget = `127.0.0.1:${newPort}`;
        changed = true;
        if (cfg.tunnel.enabled && cfg.tunnel.vps && fs.existsSync(`${cfg.tunnel.keyFile}.pub`)) {
          const { user } = splitVpsTarget(cfg.tunnel.vps);
          const syncKey = abortIfCancelled(
            await p.confirm({
              message: `Update permitlisten in VPS ${remoteAuthorizedKeysPath(user)} from ${oldPort} -> ${newPort}?`,
              initialValue: true,
            }),
          );
          if (syncKey) {
            const pubKey = fs.readFileSync(`${cfg.tunnel.keyFile}.pub`, 'utf8').trim();
            if (installOrUpdateKeyOnVps(pubKey, cfg.tunnel.vps, cfg.tunnel.vpsPort, cfg.name, cfg.role, extractHost(cfg.publicUrl), newPort, true)) {
              p.log.success(`Updated VPS authorized_keys permitlisten to ${newPort}.`);
            } else {
              p.log.warn('Could not update VPS authorized_keys automatically.');
            }
          }
        }
        p.log.info(`Reminder: update Nginx/Caddy proxy_pass on ${extractHost(cfg.publicUrl)} to 127.0.0.1:${newPort}.`);
      }
    } else if (choice === 'publicUrl') {
      const next = await promptPublicUrl(cfg.role, cfg.publicUrl);
      if (next !== cfg.publicUrl) {
        cfg.publicUrl = next;
        changed = true;
      }
    } else if (choice === 'identity') {
      const nextRole = await promptRole(cfg.role);
      const nextName = await promptName(cfg.name);
      if (nextRole !== cfg.role || nextName !== cfg.name) {
        cfg.role = nextRole;
        cfg.name = nextName;
        if (nextRole === 'vps') {
          cfg.tunnel.enabled = false;
          cfg.tunnel.mode = 'http';
        }
        changed = true;
      }
    } else if (choice === 'tunnel') {
      if (cfg.role === 'vps') {
        p.log.info('Core VPS nodes do not use an SSH reverse tunnel. Change role first if needed.');
        continue;
      }
      const mode = abortIfCancelled(
        await p.select<TransportMode>({
          message: 'Tunnel mode:',
          initialValue: cfg.tunnel.mode,
          options: [
            { value: 'ssh', label: 'SSH Reverse Tunnel to Core VPS' },
            { value: 'http', label: 'Direct HTTP / HTTPS (disabled)' },
          ],
        }),
      );
      cfg.tunnel.mode = mode;
      cfg.tunnel.enabled = mode === 'ssh';
      if (mode === 'ssh') {
        const t = await promptTunnelTarget(cfg.tunnel.vps, cfg.tunnel.vpsPort);
        cfg.tunnel.vps = t.vps;
        cfg.tunnel.vpsPort = t.vpsPort;
        cfg.tunnel.remoteBind = `127.0.0.1:${cfg.port}`;
        cfg.tunnel.localTarget = `127.0.0.1:${cfg.port}`;
        await configureSshKey(cfg);
      }
      changed = true;
    } else if (choice === 'auth') {
      await promptCredentials();
      changed = true;
    }

    if (changed) writeConfig(cfg);
  }

  return { cfg, changed };
}

async function main(): Promise<void> {
  if (process.argv.includes('--migrate')) {
    const res = migrateLegacyFiles();
    if (!res.migrated) {
      console.log('No legacy files (.env, token, secrets/shim.json, key/) found.');
    } else {
      console.log(`Migrated to secrets/config.json & secrets/auth.json. Removed: ${res.removed.join(', ') || 'none'}`);
    }
    return;
  }

  p.intro('Omni-MCP Setup & Settings');

  if (detectLegacyFiles()) {
    const migrateNow = abortIfCancelled(
      await p.confirm({
        message: 'Legacy config files (.env / token / secrets/shim.json / key/) found. Migrate them into secrets/ now?',
        initialValue: true,
      }),
    );
    if (migrateNow) {
      const res = migrateLegacyFiles();
      p.log.success(`Migrated to secrets/. Removed: ${res.removed.join(', ') || 'none'}`);
    }
  }

  const existing = readConfigOptional();
  const isFresh = !existing;
  const oldName = existing?.name;

  let result: { cfg: OmniConfig; changed: boolean };

  if (existing) {
    printConfigSummary(existing, readAuthOptional());
    const topAction = abortIfCancelled(
      await p.select<'edit' | 'wizard' | 'exit'>({
        message: 'Existing configuration found. What would you like to do?',
        options: [
          { value: 'edit', label: 'Edit settings', hint: 'Change port, domain, tunnel, name, or credentials' },
          { value: 'wizard', label: 'Run full setup wizard', hint: 'Re-run step by step' },
          { value: 'exit', label: 'Exit' },
        ],
      }),
    );
    if (topAction === 'exit') {
      p.outro('No changes made.');
      return;
    }
    result = topAction === 'edit' ? await runSettingsEditor(existing) : await runFullWizard(existing);
  } else {
    result = await runFullWizard(null);
  }

  if (result.changed && pm2Available()) {
    const restartNow = abortIfCancelled(
      await p.confirm({
        message: isFresh
          ? 'Start this node with PM2 now (`pnpm pm2:up`)?'
          : 'Settings changed. Restart everything with PM2 now (`pnpm stop && pnpm pm2:up`)?',
        initialValue: !isFresh,
      }),
    );
    if (restartNow) restartPm2(oldName, result.cfg.name);
  } else if (!pm2Available()) {
    p.log.info('PM2 not found. Install it with `npm i -g pm2` or run `pnpm start`.');
  }

  p.outro(`Done! Endpoint: ${result.cfg.publicUrl}/mcp`);
}

main().catch((err) => {
  p.log.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
