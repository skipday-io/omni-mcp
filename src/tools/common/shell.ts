import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getCwd, resolvePath } from '../../core/env.ts';
import { buildDigest, cancelActiveCommand, checkRisk, execCmd, readStoredOutput } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

export function registerShellTools(server: McpServer): void {
  server.tool(
    'run',
    'Execute a shell command with persistent cd state. Risky commands require confirmed: true.',
    {
      cmd: z.string().describe('Shell command to run'),
      confirmed: z.boolean().optional().default(false).describe('Confirm risky command'),
      cwd: z.string().optional().describe('Optional working directory'),
    },
    async ({ cmd, confirmed, cwd }) => {
      const risk = checkRisk(cmd);
      if (risk && !confirmed) {
        return errText(`Blocked risky command (${risk}). Re-run with confirmed: true to execute: ${cmd}`);
      }
      const res = await execCmd(cmd, {
        cwd: cwd ? resolvePath(cwd) : getCwd(),
        persistCwd: !cwd,
        trackCancel: true,
      });
      const out = res.combined || `(exit ${res.exit}, no output)`;
      return res.ok ? okText(out) : errText(`exit ${res.exit}:\n${out}`);
    },
  );

  server.tool(
    'run_digest',
    'Run a shell command and return a compact JSON digest {ok, exit, secs, cwd, out | excerpt+out_ref}. Prefer over run.',
    {
      cmd: z.string().describe('Shell command to run'),
      confirmed: z.boolean().optional().default(false).describe('Confirm risky command'),
      cwd: z.string().optional().describe('Optional working directory'),
    },
    async ({ cmd, confirmed, cwd }) => {
      const risk = checkRisk(cmd);
      if (risk && !confirmed) {
        return errText(`Blocked risky command (${risk}). Re-run with confirmed: true.`);
      }
      const res = await execCmd(cmd, {
        cwd: cwd ? resolvePath(cwd) : getCwd(),
        persistCwd: !cwd,
        trackCancel: true,
      });
      return okJson(buildDigest(cmd, res));
    },
  );

  server.tool(
    'out_read',
    'Read stored output from a previous run_digest ref using head, tail, lines ("a-b"), or grep.',
    {
      ref: z.string().describe('out_ref from run_digest'),
      head: z.number().int().positive().optional(),
      tail: z.number().int().positive().optional(),
      lines: z.string().optional().describe('Line range "a-b"'),
      grep: z.string().optional().describe('Regex pattern to filter lines'),
    },
    async (args) => okJson(readStoredOutput(args)),
  );

  server.tool(
    'cancel',
    'Cancel the currently running shell command.',
    {},
    async () => okJson({ cancelled: cancelActiveCommand() }),
  );

  server.tool(
    'batch',
    'Run multiple independent read-only shell commands concurrently in one round trip.',
    {
      calls: z.array(z.object({ cmd: z.string(), cwd: z.string().optional() })).describe('List of commands'),
      stop_on_error: z.boolean().optional().default(false),
    },
    async ({ calls, stop_on_error }) => {
      if (stop_on_error) {
        const results = [];
        for (const c of calls) {
          const risk = checkRisk(c.cmd);
          if (risk) {
            results.push({ ok: false, error: `Blocked risky command (${risk})`, cmd: c.cmd });
            break;
          }
          const r = await execCmd(c.cmd, { cwd: c.cwd ? resolvePath(c.cwd) : getCwd() });
          results.push(buildDigest(c.cmd, r));
          if (!r.ok) break;
        }
        return okJson({ results });
      }
      const results = await Promise.all(
        calls.map(async (c) => {
          const risk = checkRisk(c.cmd);
          if (risk) return { ok: false, error: `Blocked risky command (${risk})`, cmd: c.cmd };
          const r = await execCmd(c.cmd, { cwd: c.cwd ? resolvePath(c.cwd) : getCwd() });
          return buildDigest(c.cmd, r);
        }),
      );
      return okJson({ results });
    },
  );
}
