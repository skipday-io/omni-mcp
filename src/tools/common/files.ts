import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolvePath } from '../../core/env.ts';
import {
  execCmd,
  listChanges,
  snapshotBeforeDelete,
  snapshotBeforeWrite,
  undoChanges,
} from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}M`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)}G`;
}

export function registerFileTools(server: McpServer): void {
  server.tool(
    'ls',
    'List directory contents.',
    {
      path: z.string().optional().default('.').describe('Directory path'),
      detailed: z.boolean().optional().default(false).describe('Show size, type, and mtime'),
    },
    async ({ path: dirPath, detailed }) => {
      const target = resolvePath(dirPath);
      if (!fs.existsSync(target)) return errText(`Not found: ${target}`);
      const st = fs.statSync(target);
      if (!st.isDirectory()) return errText(`Not a directory: ${target}`);

      const names = fs.readdirSync(target).sort();
      if (!detailed) return okText(names.join('\n') || '(empty)');

      const lines = names.map((name) => {
        try {
          const s = fs.lstatSync(path.join(target, name));
          const kind = s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : '-';
          const size = formatBytes(s.size).padStart(7);
          const mtime = s.mtime.toISOString().slice(0, 16).replace('T', ' ');
          return `${kind} ${size} ${mtime} ${name}`;
        } catch {
          return `?       - ---------------- ${name}`;
        }
      });
      return okText(lines.join('\n') || '(empty)');
    },
  );

  server.tool(
    'read',
    'Read a file (defaults to first 500 lines; supports offset/limit).',
    {
      path: z.string().describe('File path to read'),
      offset: z.number().int().positive().optional().default(1).describe('1-based starting line'),
      limit: z.number().int().positive().optional().default(500).describe('Max lines to return'),
    },
    async ({ path: filePath, offset, limit }) => {
      const target = resolvePath(filePath);
      if (!fs.existsSync(target)) return errText(`Not found: ${target}`);
      const st = fs.statSync(target);
      if (st.isDirectory()) return errText(`Is a directory: ${target}`);
      if (st.size > 2 * 1024 * 1024) {
        return errText(`File too large (${formatBytes(st.size)}). Use run_digest with sed/head/tail.`);
      }
      const lines = fs.readFileSync(target, 'utf8').split('\n');
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const more = offset - 1 + limit < lines.length ? `\n… (${lines.length - (offset - 1 + limit)} more lines)` : '';
      return okText(slice.join('\n') + more);
    },
  );

  server.tool(
    'write',
    'Write content to a file (automatically snapshots existing file for undo).',
    {
      path: z.string().describe('File path to write'),
      content: z.string().describe('Content to write'),
      task_id: z.string().optional().describe('Optional task id for grouping undo'),
    },
    async ({ path: filePath, content, task_id }) => {
      const target = resolvePath(filePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      snapshotBeforeWrite(target, 'write', task_id);
      fs.writeFileSync(target, content, 'utf8');
      return okText(`Written: ${target} (${Buffer.byteLength(content, 'utf8')} bytes)`);
    },
  );

  server.tool(
    'mkdir',
    'Create a directory (recursive).',
    {
      path: z.string().describe('Directory path to create'),
    },
    async ({ path: dirPath }) => {
      const target = resolvePath(dirPath);
      fs.mkdirSync(target, { recursive: true });
      return okText(`Created: ${target}`);
    },
  );

  server.tool(
    'delete',
    'Delete a file or directory. Recursive delete requires confirmed: true.',
    {
      path: z.string().describe('Path to delete'),
      recursive: z.boolean().optional().default(false),
      confirmed: z.boolean().optional().default(false),
      task_id: z.string().optional(),
    },
    async ({ path: targetPath, recursive, confirmed, task_id }) => {
      const target = resolvePath(targetPath);
      if (!fs.existsSync(target)) return errText(`Not found: ${target}`);
      if (target === '/' || target === '/data' || target === '/home') {
        return errText(`Refusing to delete protected path: ${target}`);
      }
      const st = fs.lstatSync(target);
      if (st.isDirectory()) {
        if (!recursive) return errText(`Target is a directory; pass recursive: true and confirmed: true.`);
        if (!confirmed) return errText(`Recursive delete requires confirmed: true for ${target}`);
        fs.rmSync(target, { recursive: true, force: true });
        return okText(`Deleted directory: ${target}`);
      }
      snapshotBeforeDelete(target, 'delete', task_id);
      fs.unlinkSync(target);
      return okText(`Deleted file: ${target}`);
    },
  );

  server.tool(
    'search',
    'Find files by name pattern (glob).',
    {
      path: z.string().optional().default('.').describe('Directory to search in'),
      pattern: z.string().optional().default('*').describe('Filename glob pattern'),
      max_results: z.number().int().positive().optional().default(200),
    },
    async ({ path: dirPath, pattern, max_results }) => {
      const target = resolvePath(dirPath);
      const escaped = pattern.replace(/'/g, `'\\''`);
      const res = await execCmd(
        `find '${target.replace(/'/g, `'\\''`)}' -maxdepth 8 -not -path '*/node_modules/*' -not -path '*/.git/*' -name '${escaped}' | head -n ${max_results}`,
      );
      return okText(res.combined || '(no matches)');
    },
  );

  server.tool(
    'diff',
    'Show unified diff between two files, or file metadata for a single file.',
    {
      file: z.string().describe('Primary file path'),
      file2: z.string().optional().describe('Second file path to diff against'),
    },
    async ({ file, file2 }) => {
      const p1 = resolvePath(file);
      if (!fs.existsSync(p1)) return errText(`Not found: ${p1}`);
      if (!file2) {
        const s = fs.statSync(p1);
        return okJson({
          path: p1,
          size: s.size,
          isDirectory: s.isDirectory(),
          mtime: s.mtime.toISOString(),
          mode: (s.mode & 0o777).toString(8),
        });
      }
      const p2 = resolvePath(file2);
      if (!fs.existsSync(p2)) return errText(`Not found: ${p2}`);
      const res = await execCmd(
        `diff -u '${p1.replace(/'/g, `'\\''`)}' '${p2.replace(/'/g, `'\\''`)}'`,
      );
      return okText(res.combined || '(files are identical)');
    },
  );

  server.tool(
    'changes_list',
    'List recent file changes made by this MCP server (newest first).',
    {
      limit: z.number().int().positive().optional().default(50),
      since: z.string().optional().describe('ISO timestamp filter'),
      task_id: z.string().optional(),
      format: z.enum(['text', 'json']).optional().default('text'),
    },
    async ({ limit, since, task_id, format }) => {
      const entries = listChanges({ limit, since, task_id });
      if (format === 'json') return okJson(entries);
      if (!entries.length) return okText('(no recorded changes)');
      return okText(entries.map((e) => `${e.ts} [${e.tool}] ${e.op} ${e.path}`).join('\n'));
    },
  );

  server.tool(
    'undo',
    'Restore modified/deleted files from snapshots or remove created files. Requires confirmed: true.',
    {
      confirmed: z.boolean().optional().default(false),
      path: z.string().optional().describe('Undo changes to a single path'),
      since: z.string().optional(),
      task_id: z.string().optional(),
      limit: z.number().int().positive().optional().default(50),
    },
    async ({ confirmed, path: targetPath, since, task_id, limit }) => {
      if (!confirmed) {
        const preview = listChanges({ limit, since, task_id }).filter(
          (e) => !targetPath || path.resolve(e.path) === resolvePath(targetPath),
        );
        return okJson({
          needs_confirmation: true,
          would_affect: preview.map((e) => ({ ts: e.ts, op: e.op, path: e.path })),
        });
      }
      const result = undoChanges({
        path: targetPath ? resolvePath(targetPath) : undefined,
        since,
        task_id,
        limit,
      });
      return okJson(result);
    },
  );
}
