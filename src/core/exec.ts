import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getCwd, setCwd } from './env.ts';

const OUT_DIR = path.join(DATA_DIR, 'outputs');
const SNAP_DIR = path.join(DATA_DIR, 'snapshots');
const CHANGES_FILE = path.join(DATA_DIR, 'changes.jsonl');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SNAP_DIR, { recursive: true });

// ---- Risk gate ----
const RISKY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/i, reason: 'recursive force delete (rm -rf)' },
  { re: /\brm\s+-[a-zA-Z]*r\b.*\s+\/(\s|$)/i, reason: 'delete at root path' },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: 'filesystem format (mkfs)' },
  { re: /\bdd\b.*\bof=\/dev\//i, reason: 'raw block device write (dd)' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/i, reason: 'system power state change' },
  { re: /\bchmod\s+-R\s+777\s+\//i, reason: 'recursive world-writable permissions' },
  { re: /\bgit\s+push\s+.*(--force|-f)\b/i, reason: 'force git push' },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: 'hard git reset' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'fork bomb pattern' },
];

export function checkRisk(cmd: string): string | null {
  for (const p of RISKY_PATTERNS) {
    if (p.re.test(cmd)) return p.reason;
  }
  return null;
}

// ---- Running child tracking for cancel & shutdown ----
const activeChildren = new Set<ChildProcess>();
let activeChild: ChildProcess | null = null;

function killChildTree(child: ChildProcess | null | undefined, signal: NodeJS.Signals): void {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    /* process group may already be gone; fall back to direct kill */
  }
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
}

export function killAllActiveChildren(immediate = false): void {
  for (const child of Array.from(activeChildren)) {
    killChildTree(child, immediate ? 'SIGKILL' : 'SIGTERM');
    if (!immediate) {
      setTimeout(() => killChildTree(child, 'SIGKILL'), 800).unref();
    }
  }
  if (immediate) activeChildren.clear();
}

export function cancelActiveCommand(): boolean {
  if (!activeChild || activeChild.exitCode !== null) return false;
  const target = activeChild;
  killChildTree(target, 'SIGTERM');
  setTimeout(() => killChildTree(target, 'SIGKILL'), 1500).unref();
  return true;
}

export interface ExecResult {
  ok: boolean;
  exit: number;
  secs: number;
  stdout: string;
  stderr: string;
  combined: string;
  cwd: string;
  timedOut?: boolean;
}

export function execCmd(
  cmd: string,
  opts: {
    cwd?: string;
    timeoutMs?: number;
    persistCwd?: boolean;
    trackCancel?: boolean;
    env?: Record<string, string>;
  } = {},
): Promise<ExecResult> {
  const start = Date.now();
  const cwd = opts.cwd || getCwd();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const marker = `__OMNI_CWD_${crypto.randomBytes(6).toString('hex')}__`;
  const wrapped = opts.persistCwd
    ? `${cmd}\n__ec=$?\nprintf '\\n${marker}%s\\n' "$PWD"\nexit $__ec`
    : cmd;

  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', wrapped], {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeChildren.add(child);
    if (opts.trackCancel) activeChild = child;

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      setTimeout(() => killChildTree(child, 'SIGKILL'), 2000).unref();
    }, timeoutMs);

    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));

    child.on('close', (code) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (opts.trackCancel && activeChild === child) activeChild = null;

      let stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      let finalCwd = cwd;

      if (opts.persistCwd) {
        const idx = stdout.lastIndexOf(marker);
        if (idx !== -1) {
          const after = stdout.slice(idx + marker.length).trim().split('\n')[0]?.trim();
          if (after) finalCwd = setCwd(after);
          stdout = stdout.slice(0, idx).replace(/\n$/, '');
        }
      }

      const exitCode = code ?? (timedOut ? 124 : 1);
      const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
      resolve({
        ok: exitCode === 0 && !timedOut,
        exit: exitCode,
        secs: Number(((Date.now() - start) / 1000).toFixed(2)),
        stdout,
        stderr,
        combined,
        cwd: finalCwd,
        timedOut: timedOut || undefined,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (opts.trackCancel && activeChild === child) activeChild = null;
      resolve({
        ok: false,
        exit: 1,
        secs: Number(((Date.now() - start) / 1000).toFixed(2)),
        stdout: '',
        stderr: err.message,
        combined: err.message,
        cwd,
      });
    });
  });
}

// ---- Output digest store ----
const MAX_INLINE_BYTES = 1800;

export function storeOutput(text: string): { ref: string; bytes: number; lines: number } {
  const ref = crypto.randomBytes(5).toString('hex');
  const file = path.join(OUT_DIR, `${ref}.txt`);
  fs.writeFileSync(file, text, 'utf8');

  // Keep output store tidy (last 120 refs)
  try {
    const files = fs
      .readdirSync(OUT_DIR)
      .map((f) => ({ f, m: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const old of files.slice(120)) {
      fs.unlinkSync(path.join(OUT_DIR, old.f));
    }
  } catch {
    /* ignore */
  }

  const lines = text ? text.split('\n').length : 0;
  return { ref, bytes: Buffer.byteLength(text, 'utf8'), lines };
}

export function readStoredOutput(opts: {
  ref: string;
  head?: number;
  tail?: number;
  lines?: string;
  grep?: string;
}): Record<string, unknown> {
  const safeRef = opts.ref.replace(/[^a-f0-9]/gi, '');
  const file = path.join(OUT_DIR, `${safeRef}.txt`);
  if (!fs.existsSync(file)) return { ok: false, error: `Unknown output ref: ${opts.ref}` };

  const allLines = fs.readFileSync(file, 'utf8').split('\n');
  let selected = allLines;

  if (opts.grep) {
    const re = new RegExp(opts.grep, 'i');
    selected = allLines.filter((l) => re.test(l));
  } else if (opts.lines) {
    const m = /^(\d+)-(\d+)$/.exec(opts.lines.trim());
    if (m) {
      const a = Math.max(1, Number(m[1]));
      const b = Math.min(allLines.length, Number(m[2]));
      selected = allLines.slice(a - 1, b);
    }
  } else if (opts.head) {
    selected = allLines.slice(0, opts.head);
  } else if (opts.tail) {
    selected = allLines.slice(-opts.tail);
  }

  let text = selected.join('\n');
  let truncated = false;
  if (text.length > 16000) {
    text = text.slice(0, 16000);
    truncated = true;
  }
  return {
    ok: true,
    ref: safeRef,
    total_lines: allLines.length,
    shown: selected.length,
    truncated: truncated || undefined,
    text,
  };
}

export function buildDigest(cmd: string, res: ExecResult): Record<string, unknown> {
  const bytes = Buffer.byteLength(res.combined, 'utf8');
  const base: Record<string, unknown> = {
    ok: res.ok,
    exit: res.exit,
    secs: res.secs,
    cwd: res.cwd,
    cmd,
  };
  if (res.timedOut) base.timed_out = true;

  if (bytes <= MAX_INLINE_BYTES) {
    base.out = res.combined;
    return base;
  }

  const stored = storeOutput(res.combined);
  const lines = res.combined.split('\n');
  const head = lines.slice(0, 6);
  const tail = lines.slice(-6);
  const omitted = Math.max(0, lines.length - head.length - tail.length);
  base.excerpt = [...head, `… ${omitted} lines …`, ...tail].join('\n');
  base.out_ref = stored.ref;
  base.out_bytes = stored.bytes;
  base.out_lines = stored.lines;
  return base;
}

// ---- Change tracking & Undo ----
export interface ChangeEntry {
  id: string;
  ts: string;
  tool: string;
  op: 'create' | 'modify' | 'delete';
  path: string;
  snapshot?: string;
  task_id?: string;
}

function appendChange(entry: ChangeEntry): void {
  fs.appendFileSync(CHANGES_FILE, JSON.stringify(entry) + '\n', 'utf8');
}

export function snapshotBeforeWrite(filePath: string, tool: string, taskId?: string): void {
  const id = crypto.randomBytes(6).toString('hex');
  const ts = new Date().toISOString();
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const snap = path.join(SNAP_DIR, `${id}.bak`);
    fs.copyFileSync(filePath, snap);
    appendChange({ id, ts, tool, op: 'modify', path: filePath, snapshot: snap, task_id: taskId });
  } else {
    appendChange({ id, ts, tool, op: 'create', path: filePath, task_id: taskId });
  }
}

export function snapshotBeforeDelete(filePath: string, tool: string, taskId?: string): void {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
  const id = crypto.randomBytes(6).toString('hex');
  const ts = new Date().toISOString();
  const snap = path.join(SNAP_DIR, `${id}.bak`);
  fs.copyFileSync(filePath, snap);
  appendChange({ id, ts, tool, op: 'delete', path: filePath, snapshot: snap, task_id: taskId });
}

export function listChanges(opts: { limit?: number; since?: string; task_id?: string } = {}): ChangeEntry[] {
  if (!fs.existsSync(CHANGES_FILE)) return [];
  const raw = fs.readFileSync(CHANGES_FILE, 'utf8').trim();
  if (!raw) return [];
  let entries = raw
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l) as ChangeEntry;
      } catch {
        return null;
      }
    })
    .filter((x): x is ChangeEntry => x !== null)
    .reverse();

  if (opts.since) entries = entries.filter((e) => e.ts >= opts.since!);
  if (opts.task_id) entries = entries.filter((e) => e.task_id === opts.task_id);
  return entries.slice(0, opts.limit ?? 50);
}

export function undoChanges(opts: {
  path?: string;
  since?: string;
  task_id?: string;
  limit?: number;
}): { undone: string[]; skipped: string[] } {
  let entries = listChanges({ limit: opts.limit ?? 50, since: opts.since, task_id: opts.task_id });
  if (opts.path) {
    const target = path.resolve(opts.path);
    entries = entries.filter((e) => path.resolve(e.path) === target);
  }
  const undone: string[] = [];
  const skipped: string[] = [];

  for (const e of entries) {
    try {
      if (e.op === 'create') {
        if (fs.existsSync(e.path)) fs.unlinkSync(e.path);
        undone.push(`removed created file ${e.path}`);
      } else if ((e.op === 'modify' || e.op === 'delete') && e.snapshot && fs.existsSync(e.snapshot)) {
        fs.mkdirSync(path.dirname(e.path), { recursive: true });
        fs.copyFileSync(e.snapshot, e.path);
        undone.push(`restored ${e.path} from ${e.ts}`);
      } else {
        skipped.push(`no snapshot for ${e.path}`);
      }
    } catch (err) {
      skipped.push(`${e.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { undone, skipped };
}
