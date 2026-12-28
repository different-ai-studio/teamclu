import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { scopedObserverFixture } from './scoped-observer-fixture.js';
import { createScopedObserver } from '../../src/lib/app-api/scoped-observer.js';
import { createScopedEvidence } from '../../src/lib/app-api/scoped-evidence.js';
import { createScopedWithdrawalController } from '../../src/lib/app-api/scoped-withdrawal.js';
import type { KongPublicationAdmin } from '../../src/lib/app-api/kong-publication.js';

async function fixture(t: TestContext) {
  const { attempt, deps, env, callerLive } = scopedObserverFixture();
  const gateway = attempt.gatewayEnvironmentId;
  const key = randomBytes(32);
  const shutdown = new AbortController();
  const { scoped, probes } = createScopedEvidence(gateway, key.toString('base64url'), shutdown.signal);
  const calls: string[] = [];
  let mode = '';
  const server = createServer(async (req, res) => {
    const path = req.url!;
    calls.push(path);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { nonce, gatewayEnvironmentId, input } = JSON.parse(raw);
    assert.equal(gatewayEnvironmentId, gateway);
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.host, '127.0.0.1:9791');
    assert.equal(req.headers.authorization, undefined);
    assert.ok(
      !raw.includes(key.toString('base64url')) && !raw.includes('password') && !raw.includes('ciphertext'),
    );
    const mac = (direction: string, data: string) =>
      createHmac('sha256', key).update([direction, 'POST', path, nonce, data].join('\n')).digest('base64url');
    assert.equal(req.headers['x-teamclu-evidence-mac'], mac('request', raw));
    if (mode === 'stall') return;
    if (mode === 'redirect') {
      res.writeHead(307, { location: 'http://127.0.0.1:9791/unsafe' });
      return res.end();
    }
    let result;
    switch (path) {
      case '/v1/scoped/deployment':
        assert.deepEqual(Object.keys(input).sort(), ['appEnvironmentId', 'appId', 'gatewayEnvironmentId']);
        result = await deps.readDeployment(input);
        if (mode === 'deployment') result = { ...result, appEnvironmentId: randomUUID() };
        break;
      case '/v1/scoped/provider':
        result = await deps.observeProvider(input);
        if (mode === 'provider') result.signedProbe.nonce = randomUUID();
        break;
      case '/v1/scoped/proxy':
        assert.equal(input.method, 'GET');
        assert.equal(input.path, '/internal/api/v1/teamclu-readiness');
        result = await deps.isolatedProxy(input);
        if (mode === 'proxy') result.redirected = true;
        break;
      case '/v1/scoped/members':
        result = { revision: '1', proxyIds: ['proxy-1'] };
        break;
      case '/v1/scoped/inspect':
        result = {
          ...input,
          references: 0,
          canSign: false,
          newRequestsDenied: true,
          mounted: false,
          cacheDrained: true,
        };
        if (mode === 'unknown') delete result.mounted;
        if (mode === 'challenge') result.challenge.operationId = randomUUID();
        break;
      default:
        assert.fail('Unexpected destination');
    }
    const body = JSON.stringify({
      nonce: mode === 'replay' ? randomUUID() : nonce,
      gatewayEnvironmentId: mode === 'gateway' ? randomUUID() : gateway,
      result,
      ...(mode === 'oversize' && { padding: 'x'.repeat(300000) }),
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-teamclu-evidence-mac': mac(mode === 'bad signature' ? 'request' : 'response', body),
    });
    res.end(body);
  });
  server.listen(9791, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    shutdown.abort();
    server.closeAllConnections();
    server.close();
  });
  return {
    attempt,
    gateway,
    scoped,
    probes,
    shutdown,
    callerLive,
    calls,
    observer: createScopedObserver(scoped, env),
    set: (value: string) => {
      mode = value;
    },
  };
}

test('loopback reads live variables, observes a signed proof and sends only isolated readiness', async (t) => {
  const { attempt, observer, set, callerLive, calls } = await fixture(t);
  assert.equal(await observer.observe(attempt), true);
  assert.equal(await observer.probe(attempt), true);
  assert.deepEqual(calls, [
    '/v1/scoped/deployment',
    '/v1/scoped/deployment',
    '/v1/scoped/provider',
    '/v1/scoped/proxy',
  ]);
  for (const mode of ['deployment', 'provider']) {
    set(mode);
    assert.equal(await observer.observe(attempt), false);
  }
  set('');
  callerLive.variables.TEAMCLU_INTERNAL_API_GATEWAYS = '{}';
  assert.equal(await observer.observe(attempt), false);
  for (const mode of ['proxy', 'gateway', 'replay', 'bad signature', 'oversize', 'redirect']) {
    set(mode);
    assert.equal(await observer.probe(attempt), false);
  }
  assert.ok(!calls.includes('/unsafe'));
});

test('rejects off-scope requests before I/O, bounds stalls and cancels in-flight reads', async (t) => {
  const { scoped, attempt, probes, gateway, calls, set, shutdown } = await fixture(t);
  const scope = {
    appId: attempt.targetAppId,
    appEnvironmentId: attempt.targetAppEnvironmentId,
    gatewayEnvironmentId: gateway,
  };
  await assert.rejects(scoped.readDeployment({ ...scope, gatewayEnvironmentId: randomUUID() }));
  for (const upstreamOrigin of ['https://public.invalid', null])
    await assert.rejects(
      scoped.observeProvider({
        ...scope,
        nonce: randomUUID(),
        keyId: attempt.targetPublicKey.keyId,
        upstreamOrigin,
      }),
    );
  await assert.rejects(
    scoped.isolatedProxy({
      gatewayEnvironmentId: gateway,
      gatewayHost: attempt.gatewayHost,
      method: 'GET',
      path: attempt.path as never,
      redirect: 'error',
      headers: { 'x-teamclu-readiness-nonce': randomUUID(), 'x-teamclu-gateway-environment-id': gateway },
    }),
  );
  assert.deepEqual(calls, []);
  set('stall');
  await assert.rejects(
    probes.members(gateway, AbortSignal.timeout(100)),
    /^Error: Scoped evidence unavailable$/,
  );
  await assert.rejects(scoped.readDeployment(scope), /^Error: Scoped evidence unavailable$/);
  const pending = scoped.readDeployment(scope);
  setTimeout(() => shutdown.abort(), 100);
  await assert.rejects(pending, /^Error: Scoped evidence unavailable$/);
  assert.equal(calls.length, 3);
});

test('controller cannot acknowledge unknown or mismatched per-replica observations', async (t) => {
  const { gateway, attempt, probes, set } = await fixture(t);
  const operationId = randomUUID();
  const challenge = {
    ...attempt.caller,
    operationId,
    requestId: randomUUID(),
    generation: '1',
    bindingRevision: '1',
    version: 1,
    gatewayGeneration: '2',
    snapshotHash: 'b'.repeat(64),
    jobId: null,
    keyId: null,
    thumbprint: null,
    kind: 'identity',
    suspendedAt: new Date().toISOString(),
    removalRequestedAt: null,
    removedAt: null,
  };
  let confirmations = 0;
  const controller = createScopedWithdrawalController({
    gatewayEnvironmentId: gateway,
    probes,
    reader: () =>
      ({ environmentId: gateway, async checkScopedWithdrawal() {} }) as unknown as KongPublicationAdmin,
    report: () => {},
    async rpc(name) {
      if (name.endsWith('_challenges')) return [challenge];
      if (name.endsWith('_confirm_scoped_withdrawal')) confirmations++;
      return true;
    },
  });
  for (const mode of ['unknown', 'challenge', 'bad signature']) {
    set(mode);
    assert.equal(await controller.reconcileWithdrawal(operationId, gateway), 0);
    assert.equal(confirmations, 0);
  }
  set('');
  assert.equal(await controller.reconcileWithdrawal(operationId, gateway), 1);
  assert.equal(confirmations, 1);
});
