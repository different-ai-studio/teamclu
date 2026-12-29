import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { verifyKongProbeEvidence, verifyKongProxyPhase } from './kong-proxy-probe.js';

test('proxy checks require caller proof, reject redirects and distinguish Kong withdrawal from upstream 404', async t => {
  const fixture = {
    host: 'direct-target.test', path: '/internal/api/v1/items',
    caller: '00000000-0000-4000-8000-000000000011',
    username: 'fixture', password: 'disposable-fixture-password',
  };
  const expected = 'Basic ' + Buffer.from(fixture.username + ':' + fixture.password).toString('base64');
  let granted = false;
  let mode = 'ok';
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    const noRoute = !granted || req.method !== 'GET' || req.url !== fixture.path;
    if (req.headers.host !== fixture.host) return res.writeHead(400).end();
    if (mode === 'redirect') return res.writeHead(302, { location: fixture.path }).end();
    if (noRoute) return res.writeHead(404).end(JSON.stringify({
      message: mode === 'upstream' ? 'missing' : 'no Route matched with those values',
    }));
    if (req.headers.authorization !== expected) return res.writeHead(401).end();
    res.end(JSON.stringify({ caller: mode === 'wrong' ? fixture.password : fixture.caller, verified: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = { ...fixture, origin: 'http://127.0.0.1:' + address.port };
  assert.deepEqual(await verifyKongProxyPhase('before', config), [404]);
  granted = true;
  assert.deepEqual(await verifyKongProxyPhase('granted', config), [200, 401, 401, 404, 404]);
  mode = 'wrong';
  await assert.rejects(verifyKongProxyPhase('granted', config), /^Error: Invalid caller proof$/);
  mode = 'redirect';
  const before = calls;
  await assert.rejects(verifyKongProxyPhase('granted', config), /302/);
  assert.equal(calls, before + 1);
  granted = false;
  mode = 'upstream';
  await assert.rejects(verifyKongProxyPhase('revoked', config), /Kong no-route/);
  mode = 'ok';
  assert.deepEqual(await verifyKongProxyPhase('revoked', config), [404, 404, 404]);
});

test('protected QA probe requires fresh samples across token renewal and three confirmed withdrawals', () => {
  const sample = (status: number, mode: string, seconds: number) => ({
    timestamp: new Date(1700000000000 + seconds * 1000).toISOString(),
    probe: 'qa-2716', mode, status, requestId: String(seconds), kong: true,
    noRoute: status === 404, provider: status === 200, authorized: status === 200,
    basicStripped: status === 200, thumbprint: status === 200 ? 'x'.repeat(43) : null,
  });
  const granted = [sample(200, 'normal', 1), sample(401, 'missing', 2), sample(401, 'wrong', 3),
    sample(404, 'method', 4), sample(404, 'path', 5), sample(200, 'normal', 66)];
  const revoked = [67, 68, 69].map(seconds => sample(404, 'normal', seconds));
  const evidence = { before: [sample(404, 'normal', 0)], granted, revoked };
  verifyKongProbeEvidence(evidence);
  for (const patch of [
    { revoked: revoked.slice(0, 2) },
    { revoked: [revoked[0], revoked[0], revoked[2]] },
    { granted: [...granted.slice(0, 5), sample(200, 'normal', 60)] },
    { granted: [{ ...granted[0], basicStripped: false }, ...granted.slice(1)] },
    { granted: [{ ...granted[0], thumbprint: 'z'.repeat(43) }, ...granted.slice(1)] },
  ]) assert.throws(() => verifyKongProbeEvidence({ ...evidence, ...patch }));
});

test('selective revocation denies only the removed caller and preserves the other caller identity', async t => {
  const removed = { caller: 'first', username: 'first', password: 'fixture-a' };
  const retained = { caller: 'second', username: 'second', password: 'fixture-b' };
  let firstStatus = 200;
  let secondStatus = 200;
  let secondCaller = retained.caller;
  const server = createServer((req, res) => {
    const identity = [removed, retained].find(({ username, password }) =>
      req.headers.authorization === 'Basic ' + Buffer.from(username + ':' + password).toString('base64'));
    if (!identity) return res.writeHead(401).end();
    const first = identity === removed;
    res.writeHead(first ? firstStatus : secondStatus).end(JSON.stringify({
      caller: first ? removed.caller : secondCaller, verified: true,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = {
    origin: 'http://127.0.0.1:' + address.port,
    host: 'direct-target.test', path: '/internal/api/v1/items', ...removed, retained,
  };
  assert.deepEqual(await verifyKongProxyPhase('both', config), [200, 200]);
  await assert.rejects(verifyKongProxyPhase('selective', config), /expected 403, received 200/);
  firstStatus = 403;
  assert.deepEqual(await verifyKongProxyPhase('selective', config), [403, 200]);
  secondStatus = 403;
  await assert.rejects(verifyKongProxyPhase('selective', config), /expected 200, received 403/);
  secondStatus = 200;
  secondCaller = removed.caller;
  await assert.rejects(verifyKongProxyPhase('selective', config), /Invalid caller proof/);
});
