import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAuth } from '../src/core/config.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 8091);
const TOKEN = readAuth().bearerToken;

function req(
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: urlPath,
        method,
        headers: {
          ...headers,
          ...(payload ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function parseSseOrJson(raw: string): Record<string, unknown> {
  for (const line of raw.split('\n')) {
    if (line.startsWith('data: ')) return JSON.parse(line.slice(6)) as Record<string, unknown>;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

const tsArgs = process.features && (process.features as { typescript?: boolean }).typescript ? [] : ['--import', 'tsx'];
const child = spawn('node', [...tsArgs, path.join(ROOT, 'src', 'server.ts'), '--port', String(PORT)], {
  cwd: ROOT,
  env: { ...process.env, UV_USE_IO_URING: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let bootLog = '';
child.stdout.on('data', (d: Buffer) => (bootLog += d.toString()));
child.stderr.on('data', (d: Buffer) => (bootLog += d.toString()));

await new Promise<void>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('Timed out waiting for server: ' + bootLog)), 8000);
  child.stdout.on('data', (d: Buffer) => {
    if (d.toString().includes('listening on')) {
      clearTimeout(t);
      resolve();
    }
  });
});

try {
  const health = await req('GET', '/health');
  const oauth = await req('GET', '/.well-known/oauth-protected-resource');
  const noAuth = await req('POST', '/mcp');

  const mcpHeaders = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  const initRes = await req('POST', '/mcp', mcpHeaders, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '1.0' },
    },
  });

  const listRes = await req('POST', '/mcp', mcpHeaders, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });

  const callRes = await req('POST', '/mcp', mcpHeaders, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'system_info', arguments: {} },
  });

  const listJson = parseSseOrJson(listRes.body) as { result?: { tools?: Array<{ name: string }> } };
  const tools = (listJson.result?.tools || []).map((t) => t.name);
  const callJson = parseSseOrJson(callRes.body) as { result?: { content?: Array<{ text: string }> } };

  console.log('BOOT:', bootLog.trim());
  console.log('HEALTH:', health.status, health.body);
  console.log('OAUTH_META:', oauth.status);
  console.log('MCP_NO_AUTH:', noAuth.status);
  console.log('MCP_INIT:', initRes.status);
  console.log(`TOOLS (${tools.length}):`, tools.join(', '));
  console.log('SYSTEM_INFO:', callJson.result?.content?.[0]?.text || callRes.body);
} finally {
  child.kill('SIGTERM');
}
