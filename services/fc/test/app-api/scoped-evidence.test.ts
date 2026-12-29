import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { buildScopedDeployment } from '../../src/lib/app-api/deploy-receipt.js';
import { sealV2 } from '../../src/lib/provisioning/environment-secrets.js';
import { servingFixture } from './scoped-fc-fixture.js';
import { startScopedEvidencePeer } from '../../src/lib/app-api/scoped-evidence-peer.js';
import { createScopedFcReadback } from '../../src/lib/app-api/scoped-fc-readback.js';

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

async function fixture(t: TestContext, claim?: (nonce: string) => Promise<boolean>) {
  const { attempt, deps, env, callerLive } = scopedObserverFixture();
  const gateway = attempt.gatewayEnvironmentId;
  const key = randomBytes(32);
  const shutdown = new AbortController();
  const { scoped, probes } = createScopedEvidence(gateway, key.toString('base64url'), shutdown.signal, claim);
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

async function realPeer(t: TestContext) {
  const { attempt, env, deps, callerLive, targetLive, gateway, scope, caller, target, fc, drift } = servingFixture(t);
  const key = randomBytes(32);
  const shutdown = new AbortController();
  const token = key.toString('base64url');
  const readDeployment = createScopedFcReadback(
    async (s) => (s.appId === callerLive.appId ? caller : target),
    env,
    () => ({ routeDomain: 'origin.test', activeKey: { version: 'a', masterKey: key } }),
  );
  const seen = new Set<string>();
  const signals: import('../../src/lib/app-api/scoped-evidence-peer.js').EvidenceSources = {
    readDeployment,
    observeProvider: deps.observeProvider,
    isolatedProxy: deps.isolatedProxy,
    async claimNonce(nonce: string) {
      if (seen.has(nonce)) return false;
      seen.add(nonce);
      return true;
    },
    async allowsHost(host: string) {
      return host === attempt.gatewayHost;
    },
    async members() {
      return { revision: '3', proxyIds: ['replica'] };
    },
  };
  const stop = await startScopedEvidencePeer(gateway, token, signals);
  t.after(() => {
    shutdown.abort();
    stop();
  });
  const client = createScopedEvidence(gateway, token, shutdown.signal);
  async function send(operation: string, input: unknown, nonce = randomUUID(), secret = key) {
    const path = '/v1/scoped/' + operation;
    const raw = JSON.stringify({ nonce, gatewayEnvironmentId: gateway, input });
    const mac = createHmac('sha256', secret)
      .update(['request', 'POST', path, nonce, raw].join('\n'))
      .digest('base64url');
    const res = await fetch('http://127.0.0.1:9791' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teamclu-evidence-mac': mac },
      body: raw,
    });
    const body = await res.text();
    if (!res.ok) assert.equal(body, '');
    return res.status;
  }
  return {
    attempt,
    scope,
    client,
    caller,
    env,
    fc,
    callerLive,
    targetLive,
    send,
    signals, token, seen,
    observer: createScopedObserver(client.scoped, env),
    drift,
  };
}

test('peer authenticates both directions and checks protected GetFunction against independent serving data', async (t) => {
  const { observer, attempt, scope, client, caller, fc, callerLive, drift } = await realPeer(t);
  assert.equal(await observer.observe(attempt), true);
  assert.equal(await observer.probe(attempt), true);
  const result = await client.scoped.readDeployment(scope);
  assert.deepEqual(result.variables, callerLive.variables);
  assert.equal(JSON.stringify(result).includes('redact-me'), false);
  for (const [object, patch] of [
    [fc, { codeChecksum: '458' }],
    [fc, { functionId: 'wrong' }],
    [fc, { state: 'Inactive' }],
    [caller, { initial: false }],
    [caller, { snapshotRevision: 'a'.repeat(64) }],
    [caller, { deploymentId: randomUUID() }],
    [caller, { state: 'staged' }],
    [caller, { appEnvironmentId: randomUUID() }],
    [caller, { artifact: ['8', 'sha256:' + '1'.repeat(64), null, null] }],
    [callerLive.variables, { TEAMCLU_INTERNAL_API_GATEWAYS: '{}' }],
    [caller.receipt, { deployMarker: 'c'.repeat(32) }],
  ] as const) {
    const saved = { ...object };
    Object.assign(object, patch);
    await assert.rejects(client.scoped.readDeployment(scope));
    Object.assign(object, saved);
  }
  drift();
  await assert.rejects(client.scoped.readDeployment(scope));
});

test('peer rejects surplus internal API variables on either side while allowing unrelated FC variables', async (t) => {
  const { observer, attempt, callerLive, targetLive } = await realPeer(t);
  for (const live of [callerLive, targetLive]) {
    const variables: Record<string, string> = live.variables;
    for (const suffix of ['PASSWORD', 'USERNAME', 'JWKS', 'UNKNOWN']) {
      const key = 'TEAMCLU_INTERNAL_API_' + suffix;
      variables[key] = 'legacy';
      assert.equal(await observer.observe(attempt), false, key);
      delete variables[key];
    }
  }
  assert.equal(await observer.observe(attempt), true);
});

test('peer rejects replays, receipt injection, oversized payloads and unauthorized destinations', async (t) => {
  const { send, scope, client, attempt, signals } = await realPeer(t);
  const nonce = randomUUID();
  assert.equal(await send('deployment', scope, nonce, randomBytes(32)), 403);
  assert.equal(await send('deployment', scope, nonce), 200);
  assert.equal(await send('deployment', scope, nonce), 403);
  assert.equal(await send('deployment', { ...scope, receipt: {} }), 403);
  assert.equal(await send('deployment', { ...scope, gatewayEnvironmentId: randomUUID() }), 403);
  assert.equal(await send('deployment', { ...scope, extra: 'x'.repeat(17000) }), 403);
  assert.equal(await send('invoke', scope), 403);
  signals.allowsHost = async () => false;
  assert.equal(await createScopedObserver(client.scoped).probe(attempt), false);
  const gateway = scope.gatewayEnvironmentId;
  assert.deepEqual(await client.probes.members(gateway, AbortSignal.timeout(2000)), {
    revision: '3',
    proxyIds: ['replica'],
  });
  signals.members = async () => {
    throw Error('private diagnostics');
  };
  assert.equal(await send('members', { gatewayEnvironmentId: gateway }), 403);
});

test('peer accepts only independently matched withdrawals on an inventoried replica', async (t) => {
  const { signals, attempt, client } = await realPeer(t);
  const challenge = {
    ...attempt.caller,
    operationId: randomUUID(),
    requestId: randomUUID(),
    generation: '1',
    bindingRevision: '1',
    version: 1,
    gatewayGeneration: '2',
    snapshotHash: 'b'.repeat(64),
    jobId: null,
    keyId: null,
    thumbprint: null,
    kind: 'identity' as const,
    suspendedAt: new Date().toISOString(),
    removalRequestedAt: null,
    removedAt: null,
  };
  const inspect = (proxyId = 'replica', generation = '1') =>
    client.probes.inspect(
      { proxyId, nonce: randomUUID(), challenge: { ...challenge, generation } },
      AbortSignal.timeout(2000),
    );
  await assert.rejects(inspect());
  signals.withdrawalRpc = async () => [challenge];
  signals.inspect = async (input) => ({
    ...input,
    references: 0,
    newRequestsDenied: true,
    canSign: false,
    mounted: false,
    cacheDrained: true,
  });
  assert.equal((await inspect()).references, 0);
  await assert.rejects(inspect('other'));
  await assert.rejects(inspect('replica', '2'));
});

test('peer aborts stalled sources and caps concurrent reads', async (t) => {
  const { signals, scope, client } = await realPeer(t);
  const gateway = scope.gatewayEnvironmentId;
  let entered = 0;
  let ready!: () => void;
  const full = new Promise<void>((resolve) => {
    ready = resolve;
  });
  signals.members = async (_, signal) => {
    if (++entered === 8) ready();
    await once(signal, 'abort');
    throw Error('aborted');
  };
  const pending = Array.from({ length: 8 }, () =>
    assert.rejects(client.probes.members(gateway, AbortSignal.timeout(4000))),
  );
  await full;
  await assert.rejects(client.scoped.readDeployment(scope));
  await Promise.all(pending);
  assert.equal(entered, 8);
});

test('peer verifies both gateway credentials but releases only the requested gateway', async (t) => {
  const { attempt, client, scope, callerLive, caller, env } = await realPeer(t);
  const { appId, appEnvironmentId } = scope;
  const gatewayEnvironmentId = randomUUID(),
    secretId = randomUUID();
  const kind = callerCredentialKind(gatewayEnvironmentId, appId);
  const password = randomBytes(32).toString('base64url');
  const expected = structuredClone(callerLive.variables);
  caller.callers.push({
    binding: { ...attempt.caller, gatewayEnvironmentId, secretId, reservationId: randomUUID() },
    secret: {
      ...attempt.callerSecret,
      id: secretId,
      kind,
      ciphertext: sealV2({ appId, appEnvironmentId, kind }, secretId, password, env),
    },
    targets: ['e-' + 'a'.repeat(32) + '.gateway.test'],
  });
  await assert.rejects(client.scoped.readDeployment(scope));
  callerLive.variables = buildScopedDeployment(
    {
      appId,
      appEnvironmentId,
      teamId: caller.teamId,
      attemptId: caller.deploymentId,
      revision: caller.artifact[1]!,
    },
    caller.callers,
    [],
    env,
  );
  const response = await client.scoped.readDeployment(scope);
  assert.deepEqual(response.variables, expected);
  assert.equal(JSON.stringify(response).includes(password), false);
});

test('a signed peer reply is still rejected when the shared nonce is already consumed', async t => {
  const seen = new Set<string>();
  const { scoped, gateway, attempt } = await fixture(t, async nonce => {
    if (seen.has(nonce)) return false;
    seen.add(nonce);
    return true;
  });
  const request = { appId: attempt.targetAppId, appEnvironmentId: attempt.targetAppEnvironmentId,
    gatewayEnvironmentId: gateway, keyId: attempt.targetPublicKey.keyId, upstreamOrigin: attempt.upstreamOrigin,
    nonce: randomUUID() };
  await scoped.observeProvider(request);
  await assert.rejects(scoped.observeProvider(request), /unavailable/);
});


test('grant admission requires live signed membership and separate request/reply replay keys', async t => {
  const { scope, token, seen, signals } = await realPeer(t);
  const { requireB1Evidence } = await import('../../src/lib/app-api/b1-gate.js');
  const gateway = scope.gatewayEnvironmentId;
  const signal = AbortSignal.timeout(2000);
  const claim = (nonce: string) => signals.claimNonce(nonce, signal);
  await requireB1Evidence(gateway, token, claim);
  assert.equal(seen.size, 2, 'request and reply share one durable store without a collision');
  await assert.rejects(requireB1Evidence(gateway, token, async () => false));
  await assert.rejects(requireB1Evidence(gateway, randomBytes(32).toString('base64url'), claim));
  await assert.rejects(requireB1Evidence(randomUUID(), token, claim));
  for (const result of [{ revision: '', proxyIds: ['p'] }, { revision: '1', proxyIds: [] },
    { revision: '1', proxyIds: ['p', 'p'] }]) {
    signals.members = async () => result;
    await assert.rejects(requireB1Evidence(gateway, token, claim));
  }
  signals.members = async () => { throw Error('not ready'); };
  await assert.rejects(requireB1Evidence(gateway, token, claim));
});

test('grant transaction checks actual placement and signed evidence before bootstrap', async t => {
  const { makeB1GrantRepo } = await import('../../src/lib/app-api/b1-runtime.js');
  const { DEV_KONG_ADMIN_ORIGIN } = await import('../../src/lib/app-api/direct-kong-admin.js');
  const { scope, token, seen, signals } = await realPeer(t);
  const gateway = scope.gatewayEnvironmentId;
  const env = {
    APP_API_DIRECT_KONG_ADMIN_ORIGIN: DEV_KONG_ADMIN_ORIGIN, APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_SCOPED_KONG_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: gateway,
    APP_API_B1_ENABLED: 'true', APP_API_B1_DATABASE_URL: 'postgres://unused/test', APP_API_SCOPED_EVIDENCE_TOKEN: token,
  };
  const input = { callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(), targetAppId: scope.appId,
    targetAppEnvironmentId: scope.appEnvironmentId, operationId: randomUUID(), path: '/internal/api/v1/items', method: 'GET' };
  const placement = {
    caller: { appId: input.callerAppId, appEnvironmentId: input.callerAppEnvironmentId, gatewayEnvironmentIds: [gateway] },
    target: { appId: input.targetAppId, appEnvironmentId: input.targetAppEnvironmentId, gatewayEnvironmentIds: [gateway] },
  };
  const statements: string[] = [];
  const repo = makeB1GrantRepo(async () => ({ data: { user: { id: randomUUID() } } }), async (_, run) =>
    run(async (sql, args) => {
      statements.push(sql);
      if (sql.includes('as ready')) return { rows: [{ ready: true }] };
      if (sql.includes('amux.actors')) return { rows: [{ actor_id: randomUUID(), team_id: randomUUID() }] };
      if (sql.includes('scoped_placement')) return { rows: [{ placement }] };
      if (sql.includes('claim_nonce')) {
        const claimed = await signals.claimNonce(args[0] as string, AbortSignal.timeout(100));
        return { rows: [{ claimed }] };
      }
      throw { code: 'PT409' }; // Stop at the first write.
    }), env);
  const submit = () => repo.prepareEnvironmentApiGrant(input, randomUUID());
  env.APP_API_GATEWAY_ENVIRONMENT_ID = randomUUID();
  await assert.rejects(submit(), { statusCode: 503 });
  assert.equal(seen.size, 0);
  env.APP_API_GATEWAY_ENVIRONMENT_ID = gateway;
  const healthy = signals.members;
  signals.members = async () => { throw Error('offline'); };
  await assert.rejects(submit(), { statusCode: 503 });
  assert.ok(statements.every(sql => !sql.includes('bootstrap') && !sql.includes('claim_nonce')));
  signals.members = healthy;
  await assert.rejects(submit(), { statusCode: 409 });
  assert.equal(seen.size, 3);
  assert.match(statements.at(-1)!, /bootstrap_environment_edge/);
});
