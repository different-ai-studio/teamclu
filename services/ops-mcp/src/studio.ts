import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Agent } from 'undici';
import type { WithStudio } from './tools.js';

export const prodStudioUrl = 'http://supabase-studio.teamclu-prod.svc.cluster.local:3000/api/mcp';

// Studio can close MCP sockets while the next request is pending on a reused connection.
const studioDispatcher = new Agent({ pipelining: 0 });

type StudioStage = 'initialize' | 'tools/list' | 'tools/call';

const transportCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'EAI_AGAIN', 'ENOTFOUND', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED',
]);

function allowedTransportCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return;
  const { code } = cause;
  return typeof code === 'string' && transportCodes.has(code) ? code : undefined;
}

class StudioRequestError extends Error {
  readonly kind: string;
  readonly code?: number;
  readonly transportCode?: string;

  constructor(readonly stage: StudioStage, error: unknown) {
    super('studio_request_failed');
    if (error instanceof StreamableHTTPError || error instanceof McpError) {
      this.kind = error instanceof StreamableHTTPError ? 'http' : 'rpc';
      this.code = error.code;
    } else if (error instanceof DOMException && error.name === 'TimeoutError') {
      this.kind = 'timeout';
    } else if (error instanceof TypeError) {
      this.kind = 'transport';
      const cause: unknown = error.cause;
      this.transportCode = allowedTransportCode(cause) ?? (cause instanceof AggregateError
        ? cause.errors.map(allowedTransportCode).find(Boolean)
        : undefined);
    } else {
      this.kind = 'unexpected';
    }
  }
}

export function studioFailureAudit(error: unknown) {
  if (!(error instanceof StudioRequestError)) return {};
  return {
    studioStage: error.stage,
    studioErrorKind: error.kind,
    studioErrorCode: error.code,
    studioTransportCode: error.transportCode,
  };
}

async function studioRequest<T>(stage: StudioStage, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    throw new StudioRequestError(stage, error);
  }
}

export function connectToStudio(url: URL): WithStudio {
  return async (use) => {
    const signal = AbortSignal.timeout(60_000);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { redirect: 'error' },
      fetch: (request, init) => {
        const options = {
          ...init,
          dispatcher: studioDispatcher,
          redirect: 'error' as const,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        };
        return fetch(request, options);
      },
    });
    const client = new Client({ name: 'teamclu-ops-mcp', version: '0.1.0' });
    try {
      await studioRequest('initialize', () => client.connect(transport));
      return await use({
        async listTools() {
          const tools: Tool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const page = await studioRequest('tools/list', () => client.listTools({ cursor }, { signal }));
            tools.push(...page.tools);
            cursor = page.nextCursor;
            if (cursor === undefined) return tools;
            if (cursors.has(cursor)) throw new Error('invalid_studio_cursor');
            cursors.add(cursor);
          } while (true);
        },
        async callTool(name, args) {
          return studioRequest('tools/call', async () => {
            const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, { signal });
            return CallToolResultSchema.parse(result);
          });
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
