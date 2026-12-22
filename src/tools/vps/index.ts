import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HOST_ROLE } from '../../core/env.ts';
import { disconnectHubNode, listHubNodes, revokeHubNode } from '../../core/nodes.ts';
import { okJson } from '../../core/mcp-helpers.ts';

export function registerVpsTools(server: McpServer): void {
  if (HOST_ROLE !== 'vps') return;

  server.tool(
    'nodes_list',
    'List all Omni-MCP client nodes registered in authorized_keys and/or currently connected to this Core VPS, including live /health status and orphan/duplicate warnings.',
    {},
    async () => {
      const report = await listHubNodes();
      return okJson(report);
    },
  );

  server.tool(
    'node_disconnect',
    'Terminate a connected client node SSH reverse-tunnel process without removing its key. Preview first unless confirmed: true.',
    {
      name: z.string().optional().describe('Node name, e.g. omni-mcp-ubuntu'),
      port: z.number().int().min(1).max(65535).optional().describe('Tunnel loopback port on VPS'),
      fingerprint: z.string().optional().describe('Partial or full SHA256 fingerprint'),
      confirmed: z.boolean().optional().default(false),
    },
    async ({ name, port, fingerprint, confirmed }) => {
      const res = await disconnectHubNode({ name, port, fingerprint }, { confirmed });
      return okJson(res);
    },
  );

  server.tool(
    'node_revoke',
    'Remove a dead/orphan managed Omni-MCP tunnel key from authorized_keys and kill any active tunnel PID on its port. Never touches unrestricted personal SSH keys. Preview first unless confirmed: true.',
    {
      name: z.string().optional().describe('Node name, e.g. omni-mcp-ubuntu'),
      port: z.number().int().min(1).max(65535).optional().describe('Tunnel loopback port on VPS'),
      fingerprint: z.string().optional().describe('Partial or full SHA256 fingerprint'),
      confirmed: z.boolean().optional().default(false),
    },
    async ({ name, port, fingerprint, confirmed }) => {
      const res = await revokeHubNode({ name, port, fingerprint }, { confirmed });
      return okJson(res);
    },
  );
}
