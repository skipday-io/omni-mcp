import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  DATA_DIR,
  getCwd,
  hasBin,
  HOST_ROLE,
  IS_MACOS,
  IS_TERMUX,
  MCP_NAME,
  PLATFORM,
  probeCapabilities,
  resolvePath,
} from '../../core/env.ts';
import { buildDigest, checkRisk, execCmd } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

const RECIPES_FILE = path.join(DATA_DIR, 'recipes.json');

interface Recipe {
  id: string;
  name: string;
  desc?: string;
  steps: string[];
  updatedAt: string;
}

function loadRecipes(): Record<string, Recipe> {
  try {
    return JSON.parse(fs.readFileSync(RECIPES_FILE, 'utf8')) as Record<string, Recipe>;
  } catch {
    return {};
  }
}

function saveRecipes(data: Record<string, Recipe>): void {
  fs.writeFileSync(RECIPES_FILE, JSON.stringify(data, null, 2), 'utf8');
}

export function registerSystemTools(server: McpServer): void {
  server.tool(
    'system_info',
    'Get live system stats: platform, hostname, CPUs, RAM, loadavg, uptime, disk.',
    {},
    async () => {
      const diskRes = await execCmd(`df -h '${getCwd().replace(/'/g, `'\\''`)}' | tail -n 1`);
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      return okJson({
        name: MCP_NAME,
        host_role: HOST_ROLE,
        platform: PLATFORM,
        arch: os.arch(),
        hostname: os.hostname(),
        cpus: os.cpus().length,
        loadavg: os.loadavg().map((n) => Number(n.toFixed(2))),
        uptime_secs: Math.floor(os.uptime()),
        mem_total_mb: Math.round(totalMem / 1048576),
        mem_used_mb: Math.round((totalMem - freeMem) / 1048576),
        mem_free_mb: Math.round(freeMem / 1048576),
        disk: diskRes.combined.trim(),
        node: process.version,
        cwd: getCwd(),
      });
    },
  );

  server.tool(
    'process_list',
    'List running processes sorted by CPU usage.',
    {
      limit: z.number().int().positive().optional().default(20),
    },
    async ({ limit }) => {
      const cmd = IS_MACOS
        ? `ps -Ao pid,pcpu,pmem,comm,args -r 2>/dev/null | head -n ${limit + 1}`
        : `ps -eo pid,pcpu,pmem,comm,args --sort=-pcpu 2>/dev/null | head -n ${limit + 1} || ps -ef | head -n ${limit + 1}`;
      const res = await execCmd(cmd);
      return okText(res.combined);
    },
  );

  server.tool(
    'process_kill',
    'Terminate a process by PID.',
    {
      pid: z.number().int().positive(),
      signal: z.number().int().optional().default(15),
    },
    async ({ pid, signal }) => {
      try {
        process.kill(pid, signal);
        return okJson({ ok: true, pid, signal });
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    'ports_list',
    'List listening TCP/UDP ports.',
    {},
    async () => {
      const cmd = IS_MACOS
        ? 'lsof -iTCP -sTCP:LISTEN -P -n 2>/dev/null || netstat -an 2>/dev/null | grep LISTEN || true'
        : hasBin('ss')
          ? 'ss -tulnp 2>/dev/null || ss -tuln'
          : hasBin('lsof')
            ? 'lsof -iTCP -sTCP:LISTEN -P -n 2>/dev/null || true'
            : 'netstat -tuln 2>/dev/null || true';
      const res = await execCmd(cmd);
      return okText(res.combined || '(no output)');
    },
  );

  server.tool(
    'public_ip',
    'Get this machine public IP address.',
    {},
    async () => {
      const res = await execCmd('curl -fsS --max-time 6 https://api.ipify.org');
      return res.ok ? okText(res.combined.trim()) : errText(res.combined || 'Failed to query public IP');
    },
  );

  server.tool(
    'download',
    'Download a file from a URL to a local path.',
    {
      url: z.string().url(),
      output: z.string().optional().describe('Destination file path'),
    },
    async ({ url, output }) => {
      const dest = output ? resolvePath(output) : path.join(getCwd(), path.basename(new URL(url).pathname) || 'download.bin');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const res = await execCmd(`curl -fsSL -o '${dest.replace(/'/g, `'\\''`)}' '${url.replace(/'/g, `'\\''`)}'`);
      return res.ok ? okJson({ ok: true, path: dest, size: fs.statSync(dest).size }) : errText(res.combined);
    },
  );

  server.tool(
    'health',
    'Run a diagnostic check of platform, capabilities, PM2, disk, and network.',
    {},
    async () => {
      const caps = probeCapabilities();
      const [net, pm2] = await Promise.all([
        execCmd('curl -fsS --max-time 4 -o /dev/null -w "%{http_code}" https://1.1.1.1 2>/dev/null || echo offline'),
        hasBin('pm2') ? execCmd('pm2 jlist 2>/dev/null') : Promise.resolve({ ok: false, combined: '[]' }),
      ]);
      let pm2Apps: unknown = [];
      try {
        const parsed = JSON.parse(pm2.combined) as Array<{ name: string; pm2_env?: { status?: string; restart_time?: number } }>;
        pm2Apps = parsed.map((a) => ({
          name: a.name,
          status: a.pm2_env?.status,
          restarts: a.pm2_env?.restart_time,
        }));
      } catch {
        pm2Apps = [];
      }
      return okJson({
        ok: true,
        name: MCP_NAME,
        host_role: HOST_ROLE,
        platform: caps.platform,
        node: process.version,
        network: net.combined.trim(),
        pm2: pm2Apps,
        available_bins: Object.entries(caps.bins)
          .filter(([, v]) => v)
          .map(([k]) => k),
      });
    },
  );

  server.tool(
    'doctor',
    'Check environment for common issues (missing core tools, git, node, python, storage).',
    {},
    async () => {
      const caps = probeCapabilities();
      const checks: Array<{ id: string; ok: boolean; note: string }> = [
        { id: 'node', ok: caps.bins.node, note: process.version },
        { id: 'git', ok: caps.bins.git, note: caps.bins.git ? 'installed' : 'install git' },
        { id: 'tmux', ok: caps.bins.tmux, note: caps.bins.tmux ? 'installed' : 'install tmux for persistent sessions' },
        { id: 'pm2', ok: caps.bins.pm2, note: caps.bins.pm2 ? 'installed' : 'npm i -g pm2' },
        { id: 'python3', ok: caps.bins.python3, note: caps.bins.python3 ? 'installed' : 'optional' },
      ];
      if (IS_TERMUX) {
        checks.push({
          id: 'termux-api',
          ok: caps.bins['termux-battery-status'],
          note: caps.bins['termux-battery-status'] ? 'installed' : 'pkg install termux-api',
        });
        checks.push({
          id: 'shared-storage',
          ok: fs.existsSync(path.join(os.homedir(), 'storage')),
          note: fs.existsSync(path.join(os.homedir(), 'storage')) ? 'linked' : 'run termux-setup-storage',
        });
      }
      if (IS_MACOS) {
        checks.push({
          id: 'homebrew',
          ok: caps.bins.brew,
          note: caps.bins.brew ? 'installed' : 'install Homebrew (https://brew.sh)',
        });
        checks.push({
          id: 'osascript',
          ok: caps.bins.osascript,
          note: caps.bins.osascript ? 'available' : 'missing AppleScript runtime',
        });
        checks.push({
          id: 'screencapture',
          ok: caps.bins.screencapture,
          note: caps.bins.screencapture ? 'available (requires Screen Recording permission)' : 'missing',
        });
      }
      return okJson({ platform: PLATFORM, checks });
    },
  );

  server.tool(
    'smart_install',
    'Install packages using the appropriate manager (auto -> pkg on Termux, brew on macOS, apt-get on Ubuntu; or pip/npm/pnpm).',
    {
      packages: z.string().describe('Space-separated package names'),
      manager: z.enum(['auto', 'pkg', 'apt', 'brew', 'pip', 'npm', 'pnpm']).optional().default('auto'),
      dry_run: z.boolean().optional().default(false),
    },
    async ({ packages, manager, dry_run }) => {
      if (/[;&|`$<>]/.test(packages)) return errText('Invalid characters in package list');
      const mgr = manager === 'auto' ? (IS_TERMUX ? 'pkg' : IS_MACOS ? 'brew' : 'apt') : manager;
      let cmd = '';
      if (mgr === 'pkg') cmd = `pkg install -y ${packages}`;
      else if (mgr === 'apt') cmd = `sudo -n apt-get install -y ${packages}`;
      else if (mgr === 'brew') cmd = `brew install ${packages}`;
      else if (mgr === 'pip') cmd = `python3 -m pip install ${packages}`;
      else if (mgr === 'npm') cmd = `npm install -g ${packages}`;
      else if (mgr === 'pnpm') cmd = `pnpm add -g ${packages}`;

      if (dry_run) return okJson({ dry_run: true, manager: mgr, cmd });
      const res = await execCmd(cmd, { timeoutMs: 300_000 });
      return okJson(buildDigest(cmd, res));
    },
  );

  server.tool(
    'context_pack',
    'Compact environment summary in one call. Pass etag to get {unchanged: true} when unchanged.',
    {
      cwd: z.string().optional(),
      etag: z.string().optional(),
    },
    async ({ cwd, etag }) => {
      const target = cwd ? resolvePath(cwd) : getCwd();
      const gitRes = await execCmd('git rev-parse --abbrev-ref HEAD 2>/dev/null && git status --short | head -n 20', { cwd: target });
      const payload = {
        platform: PLATFORM,
        hostname: os.hostname(),
        node: process.version,
        cwd: target,
        git: gitRes.ok ? gitRes.combined.trim() : null,
      };
      const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
      if (etag && etag === hash) return okJson({ unchanged: true, etag: hash });
      return okJson({ etag: hash, ...payload });
    },
  );

  // ---- Cron tools (if crontab exists) ----
  if (hasBin('crontab')) {
    server.tool('cron_list', 'List user crontab entries.', {}, async () => {
      const res = await execCmd('crontab -l 2>/dev/null || echo "(empty crontab)"');
      return okText(res.combined);
    });

    server.tool(
      'cron_add',
      'Add a labeled recurring cron job (5-field cron schedule).',
      {
        schedule: z.string().describe('5-field cron expression, e.g. "*/5 * * * *"'),
        command: z.string().describe('Command to execute'),
        label: z.string().optional().default('omni-job'),
      },
      async ({ schedule, command, label }) => {
        const tag = `# omni-mcp:${label.replace(/\s+/g, '_')}`;
        const existing = (await execCmd('crontab -l 2>/dev/null || true')).stdout
          .split('\n')
          .filter((l) => l.trim() && !l.includes(tag));
        existing.push(`${schedule} ${command} ${tag}`);
        const content = existing.join('\n') + '\n';
        const res = await execCmd(`printf '%s' '${content.replace(/'/g, `'\\''`)}' | crontab -`);
        return res.ok ? okJson({ ok: true, label, schedule, command }) : errText(res.combined);
      },
    );

    server.tool(
      'cron_remove',
      'Remove a cron job by its label.',
      {
        label: z.string().describe('Exact label used in cron_add'),
      },
      async ({ label }) => {
        const tag = `# omni-mcp:${label.replace(/\s+/g, '_')}`;
        const existing = (await execCmd('crontab -l 2>/dev/null || true')).stdout.split('\n');
        const filtered = existing.filter((l) => l.trim() && !l.includes(tag));
        const content = filtered.length ? filtered.join('\n') + '\n' : '';
        const res = await execCmd(`printf '%s' '${content.replace(/'/g, `'\\''`)}' | crontab -`);
        return res.ok ? okJson({ ok: true, removed: label }) : errText(res.combined);
      },
    );
  }

  // ---- GitHub PR tool (if gh exists) ----
  if (hasBin('gh')) {
    server.tool(
      'git_pr',
      'GitHub PR operations via gh CLI: list, status, view, diff, create.',
      {
        action: z.enum(['list', 'status', 'view', 'diff', 'create']),
        repo: z.string().optional(),
        number: z.string().optional(),
        state: z.string().optional().default('open'),
        limit: z.number().int().positive().optional().default(10),
        title: z.string().optional(),
        body: z.string().optional(),
        base: z.string().optional().default('main'),
      },
      async ({ action, repo, number, state, limit, title, body, base }) => {
        const repoFlag = repo ? ` -R '${repo.replace(/'/g, `'\\''`)}'` : '';
        let cmd = '';
        if (action === 'list') cmd = `gh pr list${repoFlag} --state ${state} --limit ${limit}`;
        else if (action === 'status') cmd = `gh pr status${repoFlag}`;
        else if (action === 'view') cmd = `gh pr view ${number || ''}${repoFlag}`;
        else if (action === 'diff') cmd = `gh pr diff ${number || ''}${repoFlag}`;
        else if (action === 'create') {
          if (!title) return errText('title is required for create');
          cmd = `gh pr create${repoFlag} --base '${base.replace(/'/g, `'\\''`)}' --title '${title.replace(/'/g, `'\\''`)}' --body '${(body || '').replace(/'/g, `'\\''`)}'`;
        }
        const res = await execCmd(cmd);
        return okJson(buildDigest(cmd, res));
      },
    );
  }

  // ---- Recipes ----
  server.tool('recipe_list', 'List saved multi-step task recipes.', {}, async () => {
    return okJson(Object.values(loadRecipes()));
  });

  server.tool(
    'recipe_save',
    'Save a reusable multi-step shell recipe.',
    {
      recipe: z.string().describe('Recipe id'),
      name: z.string().describe('Display name'),
      desc: z.string().optional(),
      steps: z.array(z.string()).min(1),
    },
    async ({ recipe, name, desc, steps }) => {
      const all = loadRecipes();
      all[recipe] = { id: recipe, name, desc, steps, updatedAt: new Date().toISOString() };
      saveRecipes(all);
      return okJson({ ok: true, recipe: all[recipe] });
    },
  );

  server.tool(
    'recipe_run',
    'Run a saved recipe by id.',
    {
      recipe: z.string(),
      confirmed: z.boolean().optional().default(false),
    },
    async ({ recipe, confirmed }) => {
      const rec = loadRecipes()[recipe];
      if (!rec) return errText(`Unknown recipe: ${recipe}`);
      const results = [];
      for (const step of rec.steps) {
        const risk = checkRisk(step);
        if (risk && !confirmed) {
          return errText(`Recipe step blocked (${risk}): ${step}. Re-run with confirmed: true.`);
        }
        const r = await execCmd(step);
        results.push(buildDigest(step, r));
        if (!r.ok) break;
      }
      return okJson({ recipe: rec.id, results });
    },
  );

  // ---- Optional Media Tools (registered only if binary installed) ----
  if (hasBin('qrencode')) {
    server.tool(
      'qrcode',
      'Generate a QR code PNG image using qrencode.',
      {
        text: z.string(),
        output: z.string().optional().default('qrcode.png'),
      },
      async ({ text, output }) => {
        const dest = resolvePath(output);
        const res = await execCmd(`qrencode -o '${dest.replace(/'/g, `'\\''`)}' '${text.replace(/'/g, `'\\''`)}'`);
        return res.ok ? okJson({ ok: true, path: dest }) : errText(res.combined);
      },
    );
  }

  if (hasBin('magick') || hasBin('convert')) {
    const im = hasBin('magick') ? 'magick' : 'convert';
    server.tool(
      'image_process',
      'Process an image via ImageMagick: info, resize, crop, rotate.',
      {
        action: z.enum(['info', 'resize', 'crop', 'rotate']),
        input: z.string(),
        output: z.string().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        degrees: z.number().optional(),
      },
      async ({ action, input, output, width, height, degrees }) => {
        const src = resolvePath(input);
        const dst = output ? resolvePath(output) : src;
        let cmd = '';
        if (action === 'info') cmd = `${im} identify '${src.replace(/'/g, `'\\''`)}'`;
        else if (action === 'resize') cmd = `${im} '${src.replace(/'/g, `'\\''`)}' -resize ${width || ''}x${height || ''} '${dst.replace(/'/g, `'\\''`)}'`;
        else if (action === 'crop') cmd = `${im} '${src.replace(/'/g, `'\\''`)}' -crop ${width || 100}x${height || 100}+0+0 +repage '${dst.replace(/'/g, `'\\''`)}'`;
        else if (action === 'rotate') cmd = `${im} '${src.replace(/'/g, `'\\''`)}' -rotate ${degrees ?? 90} '${dst.replace(/'/g, `'\\''`)}'`;
        const res = await execCmd(cmd);
        return res.ok ? okText(res.combined || `Saved: ${dst}`) : errText(res.combined);
      },
    );
  }

  if (hasBin('tesseract')) {
    server.tool(
      'text_extract',
      'Extract text from an image via Tesseract OCR.',
      {
        input: z.string(),
        lang: z.string().optional().default('eng'),
      },
      async ({ input, lang }) => {
        const src = resolvePath(input);
        const res = await execCmd(`tesseract '${src.replace(/'/g, `'\\''`)}' stdout -l '${lang.replace(/'/g, `'\\''`)}' 2>/dev/null`);
        return res.ok ? okText(res.combined) : errText(res.combined);
      },
    );
  }

  server.tool(
    'speedtest',
    'Measure network download throughput (uses speedtest CLI if installed, otherwise Cloudflare curl probe).',
    {
      bytes: z.number().int().positive().optional().default(10_000_000).describe('Probe size in bytes for curl fallback'),
    },
    async ({ bytes }) => {
      if (hasBin('speedtest')) {
        const r = await execCmd('speedtest --accept-license --accept-gdpr -f json 2>/dev/null || speedtest --simple', { timeoutMs: 90_000 });
        return r.ok ? okText(r.combined) : errText(r.combined);
      }
      if (hasBin('speedtest-cli')) {
        const r = await execCmd('speedtest-cli --simple', { timeoutMs: 90_000 });
        return r.ok ? okText(r.combined) : errText(r.combined);
      }
      const cfUrl = ['https:/', 'speed.cloudflare.com', `__down?bytes=${bytes}`].join('/');
      const r = await execCmd(
        `curl -fsS -o /dev/null -w '{"bytes":%{size_download},"time_sec":%{time_total},"speed_bytes_per_sec":%{speed_download}}' '${cfUrl}'`,
        { timeoutMs: 45_000 },
      );
      if (!r.ok) return errText(r.combined || 'Speedtest failed');
      try {
        const d = JSON.parse(r.combined) as { bytes: number; time_sec: number; speed_bytes_per_sec: number };
        const mbps = Number(((d.speed_bytes_per_sec * 8) / 1_000_000).toFixed(2));
        return okJson({ ok: true, method: 'cloudflare-curl', mbps, ...d });
      } catch {
        return okText(r.combined);
      }
    },
  );

  if (hasBin('rclone')) {
    server.tool(
      'cloud_sync',
      'Run rclone operations (listremotes, ls, copy, sync, check). Sync requires confirmed: true.',
      {
        action: z.enum(['listremotes', 'ls', 'copy', 'sync', 'check']),
        src: z.string().optional(),
        dst: z.string().optional(),
        confirmed: z.boolean().optional().default(false),
      },
      async ({ action, src, dst, confirmed }) => {
        const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
        let cmd = '';
        if (action === 'listremotes') {
          cmd = 'rclone listremotes';
        } else if (action === 'ls') {
          if (!src) return errText('src is required for ls');
          cmd = `rclone ls ${q(src)}`;
        } else {
          if (!src || !dst) return errText(`src and dst are required for ${action}`);
          if (action === 'sync' && !confirmed) {
            return errText(`rclone sync can delete destination files. Re-run with confirmed: true.`);
          }
          cmd = `rclone ${action} ${q(src)} ${q(dst)}`;
        }
        const r = await execCmd(cmd, { timeoutMs: 300_000 });
        return okJson(buildDigest(cmd, r));
      },
    );
  }
}
