import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connectToStudio, studioFailureAudit } from '../src/studio.js';

test('Studio transport initializes, traverses all catalog pages and preserves tool results', async (t) => {
  const calls: unknown[] = [];
  const connections: Array<string | undefined> = [];
  const sockets = new Set<http.IncomingMessage['socket']>();
  let receivedAuthorization = false;
  const upstream = http.createServer(async (req, res) => {
    connections.push(req.headers.connection);
    sockets.add(req.socket);
    receivedAuthorization ||= req.headers.authorization !== undefined;
    const server = new Server({ name: 'studio-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => params?.cursor === 'second'
      ? { tools: [{ name: 'list_migrations', inputSchema: { type: 'object' } }] }
      : { nextCursor: 'second', tools: [{ name: 'list_tables', inputSchema: { type: 'object' } }] });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      calls.push(params);
      return {
        content: [{ type: 'text', text: 'fixture' }],
        structuredContent: { checked: true },
      };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      await server.close();
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const withStudio = connectToStudio(new URL(`http://127.0.0.1:${address.port}/api/mcp`));
  await withStudio(async (studio) => {
    assert.deepEqual((await studio.listTools()).map((tool) => tool.name), ['list_tables', 'list_migrations']);
    const result = await studio.callTool('list_tables', { schemas: ['public'] });
    assert.deepEqual(result.structuredContent, { checked: true });
    assert.deepEqual(result.content, [{ type: 'text', text: 'fixture' }]);
  });
  assert.deepEqual(calls, [{ name: 'list_tables', arguments: { schemas: ['public'] } }]);
  assert.equal(receivedAuthorization, false);
  assert.ok(connections.length > 1);
  assert.deepEqual(connections, connections.map(() => 'close'));
  assert.equal(sockets.size, connections.length);
});

test('Studio HTTP failures retain a safe stage and status for auditing', async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(502).end('upstream response detail');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const withStudio = connectToStudio(new URL(`http://127.0.0.1:${address.port}/api/mcp`));
  await assert.rejects(withStudio((studio) => studio.listTools()), {
    message: 'studio_request_failed', stage: 'initialize', kind: 'http', code: 502,
  });
});

test('Studio transport audits keep only recognized connection cause codes', async (t) => {
  const destination = new URL('http://127.0.0.1:3000/api/mcp');
  const withStudio = connectToStudio(destination);
  const cause = Object.assign(new Error('private host and socket detail'), { code: 'UND_ERR_SOCKET' });
  let failure: unknown = cause;
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('private fetch detail', { cause: failure });
  });

  async function assertAudit(transportCode?: string) {
    await assert.rejects(withStudio((studio) => studio.listTools()), (error) => {
      assert.deepEqual(JSON.parse(JSON.stringify(studioFailureAudit(error))), {
        studioStage: 'initialize',
        studioErrorKind: 'transport',
        ...(transportCode ? { studioTransportCode: transportCode } : {}),
      });
      return true;
    });
  }

  await assertAudit('UND_ERR_SOCKET');
  failure = new AggregateError([Object.assign(new Error('private DNS detail'), { code: 'EAI_AGAIN' })]);
  await assertAudit('EAI_AGAIN');
  failure = Object.assign(new Error('private error detail'), { code: 'UNRECOGNIZED_PRIVATE_DATA' });
  await assertAudit();
});
