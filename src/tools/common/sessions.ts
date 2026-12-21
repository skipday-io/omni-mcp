import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getCwd, hasBin } from '../../core/env.ts';
import { checkRisk, execCmd } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

function safeSessionName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'omni-mcp';
}

export function registerSessionTools(server: McpServer): void {
  if (!hasBin('tmux')) return;

  server.tool(
    'session_start',
    'Start (or ensure) a persistent tmux session.',
    {
      session: z.string().optional().default('omni-mcp').describe('Session name'),
    },
    async ({ session }) => {
      const s = safeSessionName(session);
      const res = await execCmd(
        `tmux has-session -t '${s}' 2>/dev/null || tmux new-session -d -s '${s}' -c '${getCwd().replace(/'/g, `'\\''`)}'`,
      );
      return res.ok ? okJson({ ok: true, session: s }) : errText(res.combined || 'Failed to start tmux session');
    },
  );

  server.tool(
    'session_run',
    'Send a command to a persistent tmux session without blocking. Poll output with session_poll.',
    {
      cmd: z.string().describe('Command to execute in tmux session'),
      session: z.string().optional().default('omni-mcp'),
      confirmed: z.boolean().optional().default(false),
    },
    async ({ cmd, session, confirmed }) => {
      const risk = checkRisk(cmd);
      if (risk && !confirmed) {
        return errText(`Blocked risky command (${risk}). Re-run with confirmed: true.`);
      }
      const s = safeSessionName(session);
      await execCmd(`tmux has-session -t '${s}' 2>/dev/null || tmux new-session -d -s '${s}'`);
      const escaped = cmd.replace(/'/g, `'\\''`);
      const res = await execCmd(`tmux send-keys -t '${s}' '${escaped}' C-m && sleep 0.4 && tmux capture-pane -t '${s}' -p -S -40`);
      return res.ok ? okText(res.combined) : errText(res.combined);
    },
  );

  server.tool(
    'session_poll',
    'Capture recent output from a running tmux session.',
    {
      session: z.string().optional().default('omni-mcp'),
      lines: z.number().int().positive().optional().default(80),
    },
    async ({ session, lines }) => {
      const s = safeSessionName(session);
      const res = await execCmd(`tmux capture-pane -t '${s}' -p -S -${lines}`);
      return res.ok ? okText(res.combined) : errText(res.combined || `Session '${s}' not found`);
    },
  );

  server.tool(
    'session_list',
    'List live tmux sessions.',
    {},
    async () => {
      const res = await execCmd(`tmux list-sessions -F '#{session_name} windows=#{session_windows} attached=#{session_attached}' 2>/dev/null || true`);
      return okText(res.combined || '(no active tmux sessions)');
    },
  );

  server.tool(
    'session_kill',
    'Kill a tmux session.',
    {
      session: z.string().optional().default('omni-mcp'),
    },
    async ({ session }) => {
      const s = safeSessionName(session);
      const res = await execCmd(`tmux kill-session -t '${s}'`);
      return res.ok ? okJson({ ok: true, killed: s }) : errText(res.combined);
    },
  );
}
