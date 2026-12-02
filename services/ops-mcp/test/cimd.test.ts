import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createCimdFetch } from '../src/cimd.js';

test('only approved Codex metadata GET requests use the CONNECT proxy', async (t) => {
  const destinations: string[] = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    destinations.push(request.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');

  const clientId = 'https://chatgpt.com/oauth/codex/client.json';
  const { fetchMetadata, close } = createCimdFetch(`http://127.0.0.1:${address.port}`, [clientId]);
  t.after(close);
  await assert.rejects(fetchMetadata('https://qyapi.weixin.qq.com/cgi-bin/gettoken'), /metadata request denied/);
  await assert.rejects(fetchMetadata('http://supabase-studio.teamclu-prod.svc.cluster.local:3000/api/mcp'), /metadata request denied/);
  await assert.rejects(fetchMetadata(`${clientId}?extra=1`), /metadata request denied/);
  await assert.rejects(fetchMetadata(clientId, { method: 'POST' }), /metadata request denied/);
  assert.deepEqual(destinations, []);

  await assert.rejects(fetchMetadata(clientId, { signal: AbortSignal.timeout(2000) }));
  assert.deepEqual(destinations, ['chatgpt.com:443']);
});
