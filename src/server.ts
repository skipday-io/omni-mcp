import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { readConfig } from './core/config.ts';
import { PLATFORM, probeCapabilities } from './core/env.ts';
import { killAllActiveChildren } from './core/exec.ts';
import { createOAuthGateway, sendJson } from './core/oauth.ts';
import { registerFileTools } from './tools/common/files.ts';
import { registerSessionTools } from './tools/common/sessions.ts';
import { registerShellTools } from './tools/common/shell.ts';
import { registerSystemTools } from './tools/common/system.ts';
import { registerLinuxTools } from './tools/linux/index.ts';
import { registerMacosTools } from './tools/macos/index.ts';
import { registerTermuxTools } from './tools/termux/index.ts';
import { registerVpsTools } from './tools/vps/index.ts';

function readCliFlag(flag: string): string | undefined {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const cfg = readConfig();
const MCP_NAME = cfg.name;
const HOST_ROLE = cfg.role;
const PORT = Number(readCliFlag('--port') ?? cfg.port);
const HOST = readCliFlag('--host') ?? cfg.host;
const PUBLIC_URL = cfg.publicUrl.replace(/[/]+$/, '');

const oauth = createOAuthGateway(PUBLIC_URL, {
  serviceName: MCP_NAME,
  hostRole: HOST_ROLE,
});
const caps = probeCapabilities();

function buildMcpServer(): McpServer {
  const server = new McpServer({
    name: MCP_NAME,
    version: '1.0.0',
  });
  registerShellTools(server);
  registerFileTools(server);
  registerSessionTools(server);
  registerSystemTools(server);
  registerTermuxTools(server);
  registerMacosTools(server);
  registerLinuxTools(server);
  registerVpsTools(server);
  return server;
}

function readJsonBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://local');
    const p = url.pathname;

    if (p === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: MCP_NAME,
        host_role: HOST_ROLE,
        platform: PLATFORM,
        node: process.version,
        runtime: 'direct-ts',
      });
    }

    if (await oauth.handleOAuthRoute(req, res, url)) return;

    if (p === '/mcp') {
      if (!oauth.bearerOk(req)) {
        return sendJson(res, 401, { error: 'unauthorized' }, oauth.unauthorizedHeader());
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        // Stateless mode: no long-lived SSE stream or server-side session to tear down.
        return sendJson(res, 405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed in stateless mode.' },
          id: null,
        });
      }

      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error' },
          id: null,
        });
      }

      const mcpServer = buildMcpServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on('close', () => {
        void transport.close();
        void mcpServer.close();
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    return sendJson(res, 404, { error: 'not_found' });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('omni-mcp error:', msg);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
    else res.end();
  }
});

httpServer.requestTimeout = 0;
httpServer.headersTimeout = 30_000;
httpServer.keepAliveTimeout = 65_000;

httpServer.listen(PORT, HOST, () => {
  const activeBins = Object.entries(caps.bins)
    .filter(([, ok]) => ok)
    .map(([k]) => k);
  console.log(
    `${MCP_NAME} (${PLATFORM}/${HOST_ROLE}, node ${process.version}) listening on http://${HOST}:${PORT} public=${PUBLIC_URL} bins=${activeBins.length}`,
  );
});

httpServer.on('error', (err) => {
  console.error(`${MCP_NAME} failed to listen on http://${HOST}:${PORT}:`, err.message);
  killAllActiveChildren(true);
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  killAllActiveChildren(false);
  try {
    oauth.flush();
  } catch {
    /* ignore flush error during shutdown */
  }
  httpServer.close(() => {
    killAllActiveChildren(true);
    process.exit(0);
  });
  httpServer.closeAllConnections?.();
  setTimeout(() => {
    console.error(`${MCP_NAME} force-exiting after ${signal}`);
    killAllActiveChildren(true);
    process.exit(0);
  }, 1500).unref();
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
  process.on(sig, () => shutdown(sig));
}

process.on('exit', () => {
  killAllActiveChildren(true);
});
