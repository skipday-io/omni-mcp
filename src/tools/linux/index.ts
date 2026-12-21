import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HAS_DISPLAY, hasBin, IS_MACOS, IS_TERMUX, resolvePath } from '../../core/env.ts';
import { buildDigest, execCmd } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function registerLinuxTools(server: McpServer): void {
  if (IS_TERMUX || IS_MACOS) return;

  // ---- systemd / journalctl ----
  if (hasBin('systemctl')) {
    server.tool(
      'service_status',
      'Check status of a systemd service (or list failed/active services).',
      {
        unit: z.string().optional().describe('Systemd unit name, e.g. nginx or caddy'),
      },
      async ({ unit }) => {
        const cmd = unit
          ? `systemctl status ${shQuote(unit)} --no-pager -l`
          : `systemctl list-units --type=service --state=running --no-pager`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'service_control',
      'Start, stop, restart, or reload a systemd service. Requires confirmed: true.',
      {
        unit: z.string(),
        action: z.enum(['start', 'stop', 'restart', 'reload']),
        confirmed: z.boolean().optional().default(false),
      },
      async ({ unit, action, confirmed }) => {
        if (!confirmed) {
          return errText(`Confirm systemd action: systemctl ${action} ${unit} (pass confirmed: true).`);
        }
        const cmd = `sudo -n systemctl ${action} ${shQuote(unit)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  if (hasBin('journalctl')) {
    server.tool(
      'journal_logs',
      'Read systemd journal logs for a unit or the system.',
      {
        unit: z.string().optional(),
        lines: z.number().int().positive().optional().default(100),
        since: z.string().optional().describe('e.g. "1 hour ago" or "today"'),
      },
      async ({ unit, lines, since }) => {
        const parts = ['journalctl --no-pager', `-n ${lines}`];
        if (unit) parts.push(`-u ${shQuote(unit)}`);
        if (since) parts.push(`--since ${shQuote(since)}`);
        const cmd = parts.join(' ');
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  // ---- Docker ----
  if (hasBin('docker')) {
    server.tool(
      'docker_ps',
      'List Docker containers.',
      { all: z.boolean().optional().default(false) },
      async ({ all }) => {
        const cmd = `docker ps ${all ? '-a' : ''} --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'`;
        const r = await execCmd(cmd);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );

    server.tool(
      'docker_logs',
      'Fetch logs from a Docker container.',
      {
        container: z.string(),
        tail: z.number().int().positive().optional().default(100),
      },
      async ({ container, tail }) => {
        const cmd = `docker logs --tail ${tail} ${shQuote(container)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'docker_exec',
      'Run a command inside a running Docker container.',
      {
        container: z.string(),
        cmd: z.string(),
      },
      async ({ container, cmd: inner }) => {
        const cmd = `docker exec ${shQuote(container)} sh -c ${shQuote(inner)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'docker_compose',
      'Run docker compose ps/up/down/restart in a directory.',
      {
        action: z.enum(['ps', 'up', 'down', 'restart', 'logs']),
        cwd: z.string(),
        service: z.string().optional(),
      },
      async ({ action, cwd, service }) => {
        const extra = action === 'up' ? ' -d' : action === 'logs' ? ' --tail 100' : '';
        const svc = service ? ` ${shQuote(service)}` : '';
        const cmd = `docker compose ${action}${extra}${svc}`;
        const r = await execCmd(cmd, { cwd });
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  // ---- GPU / Hardware / Ops ----
  if (hasBin('nvidia-smi')) {
    server.tool('gpu_info', 'Query NVIDIA GPU utilization, VRAM, temperature, and processes via nvidia-smi.', {}, async () => {
      const r = await execCmd('nvidia-smi');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  server.tool('disk_usage', 'Show mounted filesystem usage (df -h).', {}, async () => {
    const r = await execCmd('df -hT -x tmpfs -x devtmpfs');
    return r.ok ? okText(r.combined) : errText(r.combined);
  });

  if (hasBin('ufw')) {
    server.tool('firewall_status', 'Show UFW firewall status.', {}, async () => {
      const r = await execCmd('sudo -n ufw status verbose 2>&1 || ufw status 2>&1');
      return okText(r.combined);
    });
  }

  if (hasBin('pm2')) {
    server.tool('pm2_list', 'List PM2 managed processes.', {}, async () => {
      const r = await execCmd('pm2 jlist');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });

    server.tool(
      'pm2_logs',
      'Read recent PM2 logs for an app.',
      {
        app: z.string(),
        lines: z.number().int().positive().optional().default(80),
      },
      async ({ app, lines }) => {
        const cmd = `pm2 logs ${shQuote(app)} --nostream --lines ${lines}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'pm2_restart',
      'Restart a PM2 process by name.',
      { app: z.string() },
      async ({ app }) => {
        const cmd = `pm2 restart ${shQuote(app)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  // ---- Linux Desktop (only if $DISPLAY or $WAYLAND_DISPLAY) ----
  if (HAS_DISPLAY) {
    if (hasBin('wl-copy') || hasBin('xclip')) {
      server.tool('clipboard_get', 'Read Linux desktop clipboard.', {}, async () => {
        const cmd = hasBin('wl-paste') ? 'wl-paste' : 'xclip -selection clipboard -o';
        const r = await execCmd(cmd);
        return r.ok ? okText(r.combined) : errText(r.combined);
      });

      server.tool(
        'clipboard_set',
        'Set Linux desktop clipboard.',
        { text: z.string() },
        async ({ text }) => {
          const cmd = hasBin('wl-copy') ? 'wl-copy' : 'xclip -selection clipboard';
          const r = await execCmd(`printf '%s' ${shQuote(text)} | ${cmd}`);
          return r.ok ? okJson({ ok: true }) : errText(r.combined);
        },
      );
    }

    if (hasBin('grim') || hasBin('scrot')) {
      server.tool(
        'screenshot',
        'Capture a Linux desktop screenshot via grim (Wayland) or scrot (X11).',
        { output: z.string().optional().default('screenshot.png') },
        async ({ output }) => {
          const dest = resolvePath(output);
          const cmd = hasBin('grim') ? `grim ${shQuote(dest)}` : `scrot ${shQuote(dest)}`;
          const r = await execCmd(cmd);
          return r.ok ? okJson({ ok: true, path: dest }) : errText(r.combined);
        },
      );
    }

    if (hasBin('notify-send')) {
      server.tool(
        'notify',
        'Send a Linux desktop notification via notify-send.',
        {
          title: z.string().optional().default('Omni-MCP'),
          content: z.string(),
        },
        async ({ title, content }) => {
          const r = await execCmd(`notify-send ${shQuote(title)} ${shQuote(content)}`);
          return r.ok ? okJson({ ok: true }) : errText(r.combined);
        },
      );
    }
  }
}
