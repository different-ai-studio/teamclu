import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { WithStudio } from './tools.js';

export const prodStudioUrl = 'http://supabase-studio.teamclu-prod.svc.cluster.local:3000/api/mcp';

export function connectToStudio(url: URL): WithStudio {
  return async (use) => {
    const signal = AbortSignal.timeout(60_000);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { redirect: 'error' },
      fetch: (request, init) => fetch(request, { ...init, redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
    });
    const client = new Client({ name: 'teamclu-ops-mcp', version: '0.1.0' });
    try {
      await client.connect(transport);
      return await use({
        async listTools() {
          const tools: Tool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const page = await client.listTools({ cursor }, { signal });
            tools.push(...page.tools);
            cursor = page.nextCursor;
            if (cursor === undefined) return tools;
            if (cursors.has(cursor)) throw new Error('invalid_studio_cursor');
            cursors.add(cursor);
          } while (true);
        },
        async callTool(name, args) {
          const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, { signal });
          return CallToolResultSchema.parse(result);
        },
      });
    } finally {
      try {
        if (transport.sessionId) await transport.terminateSession();
      } catch {
        // Retain the original result if Studio has already closed its session.
      } finally {
        await client.close();
      }
    }
  };
}
