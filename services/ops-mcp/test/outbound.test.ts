import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createOutbound } from '../src/outbound.js';

test('both approved identity requests use CONNECT and other destinations never reach the proxy', async (t) => {
  const destinations: string[] = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    destinations.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');

  const cimd = 'https://chatgpt.com/oauth/codex/client.json';
  const outbound = createOutbound(`http://127.0.0.1:${address.port}`, [cimd]);
  t.after(() => outbound.close());
  await assert.rejects(outbound.cimdFetch(cimd, { signal: AbortSignal.timeout(2000) }));
  await assert.rejects(outbound.wecomFetch('https://qyapi.weixin.qq.com/cgi-bin/gettoken',
    { signal: AbortSignal.timeout(2000) }));
  await assert.rejects(outbound.cimdFetch(`${cimd}?extra=true`), /outbound URL denied/);
  await assert.rejects(outbound.wecomFetch('https://qyapi.weixin.qq.com:444/cgi-bin/gettoken'), /outbound URL denied/);
  await assert.rejects(outbound.wecomFetch('https://qyapi.weixin.qq.com/cgi-bin/gettoken',
    { method: 'POST' }), /outbound URL denied/);
  assert.deepEqual(destinations, ['chatgpt.com:443', 'qyapi.weixin.qq.com:443']);
});
