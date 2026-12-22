import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readConfigOptional } from './config.ts';

export interface RegisteredNodeKey {
  name: string;
  role: string;
  host: string;
  port: number;
  added: string;
  keyComment: string;
  keyBlob: string;
  fingerprint: string;
  lineIndex: number;
  commentLineIndex: number | null;
  rawLines: string[];
}

export interface LoopbackListener {
  pid?: number;
  process: string;
}

export interface HealthProbe {
  ok: boolean;
  service?: string;
  host_role?: string;
  platform?: string;
  node?: string;
}

export type HubNodeStatus = 'online' | 'tunnel_only' | 'offline';
export type HubNodeKind = 'local' | 'tunnel' | 'unmanaged_tunnel';

export interface HubNodeEntry {
  kind: HubNodeKind;
  name: string;
  role: string;
  host: string;
  port: number;
  status: HubNodeStatus;
  added?: string;
  keyComment?: string;
  fingerprint?: string;
  pid?: number;
  process?: string;
  platform?: string;
  nodeVersion?: string;
  warnings?: Array<'duplicate_port' | 'duplicate_name'>;
}

export interface HubNodesReport {
  authorizedKeysPath: string;
  summary: {
    total: number;
    online: number;
    tunnel_only: number;
    offline: number;
    warnings: number;
  };
  nodes: HubNodeEntry[];
}

export interface NodeSelector {
  name?: string;
  port?: number;
  fingerprint?: string;
}

const COMMENT_RE =
  /^#\s*Omni-MCP reverse tunnel:\s*([^\s(]+)(?:\s*\(([^,)]+)(?:,\s*([^)]+))?\))?\s*->\s*127\.0\.0\.1:(\d+)(?:\s*\[added\s+([^\]]+)\])?/;
const PERMIT_LISTEN_RE = /permitlisten="127\.0\.0\.1:(\d+)"/;
const KEY_TYPE_RE = /\b(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/=]+)(?:\s+(.*))?$/;

export function resolveAuthorizedKeysPath(customPath?: string): string {
  if (customPath?.trim()) return customPath.trim();
  const cfgPath = readConfigOptional()?.authorizedKeysPath;
  if (cfgPath?.trim()) return cfgPath.trim();
  return path.join(os.homedir(), '.ssh', 'authorized_keys');
}

function keyFingerprint(keyBlob: string): string {
  try {
    const hash = crypto.createHash('sha256').update(Buffer.from(keyBlob, 'base64')).digest('base64').replace(/=+$/, '');
    return `SHA256:${hash.slice(0, 12)}`;
  } catch {
    return `SHA256:${keyBlob.slice(0, 12)}`;
  }
}

/**
 * Parse ONLY managed restricted reverse-tunnel entries from authorized_keys.
 * Unrestricted personal login keys are NEVER matched or returned.
 */
export function parseAuthorizedKeys(content: string): RegisteredNodeKey[] {
  const lines = content.split(/\r?\n/);
  const entries: RegisteredNodeKey[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    // Strict safety guard: require restrict, port-forwarding, and loopback permitlisten.
    const permitMatch = PERMIT_LISTEN_RE.exec(line);
    if (!permitMatch) continue;
    if (!/\brestrict\b/.test(line) || !/\bport-forwarding\b/.test(line)) continue;

    const keyMatch = KEY_TYPE_RE.exec(line);
    if (!keyMatch) continue;

    const port = Number(permitMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    const keyBlob = keyMatch[2];
    const keyComment = (keyMatch[3] || '').trim();

    // Check immediately preceding line for structured Omni-MCP comment.
    let commentLineIndex: number | null = null;
    let name = '';
    let role = 'unknown';
    let host = '';
    let added = '';

    if (i > 0) {
      const prev = lines[i - 1].trim();
      const cm = COMMENT_RE.exec(prev);
      if (cm) {
        commentLineIndex = i - 1;
        name = (cm[1] || '').trim();
        role = (cm[2] || 'unknown').trim();
        host = (cm[3] || '').trim();
        added = (cm[5] || '').trim();
      }
    }

    if (!name) {
      name = keyComment.split('@')[0] || `port-${port}`;
    }

    const rawLines = commentLineIndex !== null ? [lines[commentLineIndex], lines[i]] : [lines[i]];

    entries.push({
      name,
      role,
      host,
      port,
      added,
      keyComment,
      keyBlob,
      fingerprint: keyFingerprint(keyBlob),
      lineIndex: i,
      commentLineIndex,
      rawLines,
    });
  }

  return entries;
}

export function probeLoopbackListeners(): Map<number, LoopbackListener> {
  const map = new Map<number, LoopbackListener>();
  if (process.platform === 'darwin') {
    const res = spawnSync('lsof', ['-iTCP', '-sTCP:LISTEN', '-P', '-n'], { encoding: 'utf8' });
    if (res.status !== 0 || !res.stdout) return map;
    for (const line of res.stdout.split(/\r?\n/).slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 9) continue;
      const proc = cols[0];
      const pid = Number(cols[1]);
      const addr = cols[8];
      const m = /:(\d+)$/.exec(addr);
      if (!m) continue;
      const port = Number(m[1]);
      if (!map.has(port)) {
        map.set(port, { pid: Number.isInteger(pid) ? pid : undefined, process: proc });
      }
    }
    return map;
  }

  const res = spawnSync('ss', ['-tlnp'], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout) return map;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.startsWith('LISTEN')) continue;
    const addrMatch = /\s(?:127\.0\.0\.1|::1|\*|0\.0\.0\.0|\[::1\]):(\d+)\s/.exec(line);
    if (!addrMatch) continue;
    const port = Number(addrMatch[1]);
    const procMatch = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    const entry: LoopbackListener = {
      process: procMatch ? procMatch[1] : 'unknown',
      pid: procMatch ? Number(procMatch[2]) : undefined,
    };
    if (!map.has(port)) map.set(port, entry);
  }
  return map;
}

export function probeLocalHealth(port: number, timeoutMs = 1500): Promise<HealthProbe | null> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HealthProbe;
            resolve(parsed && parsed.ok ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function readRegisteredFromDisk(authorizedKeysPath: string): RegisteredNodeKey[] {
  if (!fs.existsSync(authorizedKeysPath)) return [];
  try {
    return parseAuthorizedKeys(fs.readFileSync(authorizedKeysPath, 'utf8'));
  } catch {
    return [];
  }
}

export async function listHubNodes(customAuthKeysPath?: string): Promise<HubNodesReport> {
  const authorizedKeysPath = resolveAuthorizedKeysPath(customAuthKeysPath);
  const registered = readRegisteredFromDisk(authorizedKeysPath);
  const listeners = probeLoopbackListeners();
  const cfg = readConfigOptional();
  const nodes: HubNodeEntry[] = [];
  const coveredPorts = new Set<number>();

  // 1. Local hub node itself.
  if (cfg) {
    coveredPorts.add(cfg.port);
    const localHealth = await probeLocalHealth(cfg.port);
    const listener = listeners.get(cfg.port);
    nodes.push({
      kind: 'local',
      name: cfg.name,
      role: cfg.role,
      host: (() => {
        try {
          return new URL(cfg.publicUrl).hostname;
        } catch {
          return cfg.publicUrl;
        }
      })(),
      port: cfg.port,
      status: localHealth ? 'online' : 'offline',
      pid: listener?.pid,
      process: listener?.process,
      platform: localHealth?.platform,
      nodeVersion: localHealth?.node,
    });
  }

  // 2. Duplicate detection across registered tunnel entries.
  const portCounts = new Map<number, number>();
  const nameCounts = new Map<string, number>();
  for (const r of registered) {
    portCounts.set(r.port, (portCounts.get(r.port) || 0) + 1);
    nameCounts.set(r.name, (nameCounts.get(r.name) || 0) + 1);
  }

  // 3. Probe all listening registered tunnel ports in parallel.
  const tunnelEntries = await Promise.all(
    registered.map(async (r): Promise<HubNodeEntry> => {
      coveredPorts.add(r.port);
      const listener = listeners.get(r.port);
      const warnings: Array<'duplicate_port' | 'duplicate_name'> = [];
      if ((portCounts.get(r.port) || 0) > 1) warnings.push('duplicate_port');
      if ((nameCounts.get(r.name) || 0) > 1) warnings.push('duplicate_name');

      if (!listener) {
        return {
          kind: 'tunnel',
          name: r.name,
          role: r.role,
          host: r.host,
          port: r.port,
          status: 'offline',
          added: r.added || undefined,
          keyComment: r.keyComment || undefined,
          fingerprint: r.fingerprint,
          ...(warnings.length ? { warnings } : {}),
        };
      }

      const health = await probeLocalHealth(r.port);
      return {
        kind: 'tunnel',
        name: health?.service || r.name,
        role: health?.host_role || r.role,
        host: r.host,
        port: r.port,
        status: health ? 'online' : 'tunnel_only',
        added: r.added || undefined,
        keyComment: r.keyComment || undefined,
        fingerprint: r.fingerprint,
        pid: listener.pid,
        process: listener.process,
        platform: health?.platform,
        nodeVersion: health?.node,
        ...(warnings.length ? { warnings } : {}),
      };
    }),
  );
  nodes.push(...tunnelEntries);

  // 4. Detect any unmanaged live sshd listeners responding on /health in standard MCP port ranges.
  const extraCandidates = Array.from(listeners.entries()).filter(
    ([port, info]) =>
      !coveredPorts.has(port) &&
      info.process.includes('sshd') &&
      ((port >= 8080 && port <= 8099) || (port >= 18080 && port <= 18199)),
  );
  const extraEntries = await Promise.all(
    extraCandidates.map(async ([port, info]): Promise<HubNodeEntry | null> => {
      const health = await probeLocalHealth(port);
      if (!health) return null;
      return {
        kind: 'unmanaged_tunnel',
        name: health.service || `port-${port}`,
        role: health.host_role || 'unknown',
        host: '',
        port,
        status: 'online',
        pid: info.pid,
        process: info.process,
        platform: health.platform,
        nodeVersion: health.node,
      };
    }),
  );
  for (const e of extraEntries) {
    if (e) nodes.push(e);
  }

  return {
    authorizedKeysPath,
    summary: {
      total: nodes.length,
      online: nodes.filter((n) => n.status === 'online').length,
      tunnel_only: nodes.filter((n) => n.status === 'tunnel_only').length,
      offline: nodes.filter((n) => n.status === 'offline').length,
      warnings: nodes.filter((n) => n.warnings && n.warnings.length > 0).length,
    },
    nodes,
  };
}

export function findNginxRefsForPort(port: number): string[] {
  const dirs = ['/etc/nginx/sites-enabled', '/etc/nginx/sites-available'];
  const needle = `127.0.0.1:${port}`;
  const found = new Set<string>();
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file);
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          const txt = fs.readFileSync(full, 'utf8');
          if (txt.includes(needle)) found.add(full);
        } catch {
          /* ignore unreadable file */
        }
      }
    } catch {
      /* ignore unreadable dir */
    }
  }
  return Array.from(found);
}

function matchesSelector(entry: RegisteredNodeKey, sel: NodeSelector): boolean {
  if (sel.fingerprint) {
    const q = sel.fingerprint.trim().toLowerCase();
    return entry.fingerprint.toLowerCase() === q || entry.fingerprint.toLowerCase().includes(q);
  }
  if (sel.port !== undefined) return entry.port === sel.port;
  if (sel.name) return entry.name === sel.name.trim();
  return false;
}

function hasSelector(sel: NodeSelector): boolean {
  return Boolean(sel.name?.trim() || sel.port !== undefined || sel.fingerprint?.trim());
}

function killSshdPids(pids: number[]): number[] {
  const killed: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      killed.push(pid);
    } catch {
      /* already exited */
    }
  }
  if (killed.length > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    for (const pid of killed) {
      try {
        process.kill(pid, 0);
        process.kill(pid, 'SIGKILL');
      } catch {
        /* exited cleanly */
      }
    }
  }
  return killed;
}

export async function disconnectHubNode(
  selector: NodeSelector,
  opts: { authorizedKeysPath?: string; confirmed?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (!hasSelector(selector)) {
    return { ok: false, error: 'Provide at least one selector: name, port, or fingerprint.' };
  }
  const report = await listHubNodes(opts.authorizedKeysPath);
  const matched = report.nodes.filter((n) => {
    if (n.kind === 'local') return false;
    if (selector.fingerprint) return Boolean(n.fingerprint?.toLowerCase().includes(selector.fingerprint.toLowerCase()));
    if (selector.port !== undefined) return n.port === selector.port;
    if (selector.name) return n.name === selector.name.trim();
    return false;
  });

  if (matched.length === 0) {
    return { ok: false, error: 'No matching tunnel node found.' };
  }

  const activePids = matched
    .filter((n) => n.pid && n.process?.includes('sshd'))
    .map((n) => n.pid as number);

  if (!opts.confirmed) {
    return {
      needs_confirmation: true,
      action: 'disconnect',
      matches: matched,
      activePids,
      note: 'Re-run with confirmed: true to terminate these active sshd tunnel PID(s). Keys in authorized_keys are untouched.',
    };
  }

  const killedPids = killSshdPids(Array.from(new Set(activePids)));
  return { ok: true, disconnected: matched.map((m) => ({ name: m.name, port: m.port })), killedPids };
}

export async function revokeHubNode(
  selector: NodeSelector,
  opts: { authorizedKeysPath?: string; confirmed?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (!hasSelector(selector)) {
    return { ok: false, error: 'Provide at least one selector: name, port, or fingerprint.' };
  }

  const authKeysPath = resolveAuthorizedKeysPath(opts.authorizedKeysPath);
  if (!fs.existsSync(authKeysPath)) {
    return { ok: false, error: `authorized_keys not found at ${authKeysPath}` };
  }

  const content = fs.readFileSync(authKeysPath, 'utf8');
  const registered = parseAuthorizedKeys(content);
  const matched = registered.filter((r) => matchesSelector(r, selector));

  if (matched.length === 0) {
    return {
      ok: false,
      error: 'No matching managed Omni-MCP tunnel key found in authorized_keys (personal SSH keys are never touched).',
    };
  }

  const listeners = probeLoopbackListeners();
  const activePids = Array.from(
    new Set(
      matched
        .map((m) => listeners.get(m.port))
        .filter((l): l is LoopbackListener => Boolean(l?.pid && l.process.includes('sshd')))
        .map((l) => l.pid as number),
    ),
  );
  const nginxRefs = Array.from(new Set(matched.flatMap((m) => findNginxRefsForPort(m.port))));

  if (!opts.confirmed) {
    return {
      needs_confirmation: true,
      action: 'revoke',
      authorizedKeysPath: authKeysPath,
      matches: matched.map((m) => ({
        name: m.name,
        role: m.role,
        host: m.host,
        port: m.port,
        added: m.added || undefined,
        fingerprint: m.fingerprint,
      })),
      rawLines: matched.flatMap((m) => m.rawLines),
      activePids,
      nginxRefs,
      note: 'Re-run with confirmed: true to remove ONLY the matched managed Omni-MCP key(s) and kill their active tunnel PID(s).',
    };
  }

  const removeIndices = new Set<number>();
  for (const m of matched) {
    removeIndices.add(m.lineIndex);
    if (m.commentLineIndex !== null) removeIndices.add(m.commentLineIndex);
  }

  const lines = content.split(/\r?\n/);
  const nextLines = lines.filter((_, idx) => !removeIndices.has(idx));
  const nextContent = nextLines.join('\n').replace(/\n{3,}/g, '\n\n');
  const finalContent = nextContent.endsWith('\n') || nextContent === '' ? nextContent : `${nextContent}\n`;

  const tmpPath = `${authKeysPath}.tmp`;
  fs.writeFileSync(tmpPath, finalContent, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, authKeysPath);

  const killedPids = killSshdPids(activePids);

  return {
    ok: true,
    authorizedKeysPath: authKeysPath,
    removed: matched.map((m) => ({
      name: m.name,
      role: m.role,
      host: m.host,
      port: m.port,
      fingerprint: m.fingerprint,
    })),
    killedPids,
    nginxRefs,
  };
}
