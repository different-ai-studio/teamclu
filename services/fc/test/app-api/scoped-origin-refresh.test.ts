import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { originJwks } from '../../src/lib/apps-origin-auth.js';
import { createScopedOriginRefresh } from '../../src/lib/app-api/scoped-origin-refresh.js';
import { scopedObserverFixture } from './scoped-observer-fixture.js';

function setup() {
  const { attempt } = scopedObserverFixture();
  const {
    gatewayEnvironmentId,
    gatewayGeneration,
    gatewayHost,
    targetAppId,
    targetAppEnvironmentId,
    attemptId,
    upstreamOrigin,
    requestId,
    snapshotHash,
  } = attempt;
  const config = { activeKey: { version: 'v1', masterKey: randomBytes(32) }, routeDomain: 'example.com' };
  const binding = {
    gatewayEnvironmentId,
    gatewayGeneration,
    gatewayHost,
    targetAppId,
    targetAppEnvironmentId,
    attemptId,
    upstreamOrigin,
    requestId,
    snapshotHash,
    initial: false,
    environmentCode: 'e-0123456789ab',
    appCode: null,
    slug: 'test',
    functionNamingMode: 'environment_code',
    fcFunctionName: 'e-0123456789ab',
    profile: null,
  };
  const state = { rows: [binding], afterVerify: () => {}, afterSend: () => {}, now: 0, reject: false };
  const sent: Record<string, string>[] = [];
  const reads: Record<string, unknown>[] = [];
  const scope = { lease: randomUUID(), hash: snapshotHash, generation: gatewayGeneration, current: async () => {} };
  const worker = () =>
    createScopedOriginRefresh(gatewayEnvironmentId, {
      async rpc(name, args) {
        assert.equal(name, 'app_api_scoped_origin_targets');
        reads.push(args);
        return structuredClone(state.rows);
      },
      originConfig: () => config,
      async verifyOrigin(endpoint, target) {
        assert.equal(endpoint, state.rows.find((row) => row.targetAppId === target.appId)?.upstreamOrigin);
        assert.equal(target.fcFunctionName, 'e-0123456789ab');
        state.afterVerify();
      },
      async send(url, init) {
        assert.equal(
          url,
          'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001/teamclu/origin-token',
        );
        assert.equal(init.redirect, 'error');
        assert.equal(init.method, 'POST');
        const body = JSON.parse(String(init.body));
        sent.push(body);
        state.afterSend();
        if (state.reject) throw Error('sensitive: ' + body.token);
        return Response.json({ ok: true });
      },
      now: () => state.now,
    });
  return { attempt, binding, state, sent, reads, worker, scope, config };
}

test('prepared lease uploads only the observed attempt, signed for its immutable environment', async () => {
  const { attempt, binding, scope, reads, sent, worker, config } = setup();
  await worker().prepare([attempt], scope);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1], {
    p_gateway: binding.gatewayEnvironmentId,
    p_generation: '5',
    p_hash: scope.hash,
    p_lease: scope.lease,
  });
  const [{ token, ...fields }] = sent;
  assert.deepEqual(fields, {
    environmentId: binding.gatewayEnvironmentId,
    targetAppId: binding.targetAppId,
    originHost: 'prod.cn-hangzhou-vpc.fcapp.run',
    attemptId: binding.attemptId,
  });
  const key = (env?: string) => Buffer.from(originJwks(config, binding.targetAppId, env).keys[0].k, 'base64url');
  const { payload } = await jwtVerify(token, key(binding.targetAppEnvironmentId));
  assert.equal(payload.appId, binding.targetAppId);
  assert.equal(payload.originHost, fields.originHost);
  assert.equal(payload.exp - payload.iat, 60);
  await assert.rejects(jwtVerify(token, key()));
});

test('restart rediscovers ACKs, keeps initial key derivation and stops at revocation', async () => {
  const { binding, state, reads, sent, worker, config } = setup();
  Object.assign(binding, { initial: true, functionNamingMode: 'legacy' });
  const first = worker();
  await first.renew();
  state.now = 19000;
  await first.renew();
  assert.equal(sent.length, 1);
  state.now = 20000;
  await first.renew();
  assert.equal(sent.length, 2);
  await worker().renew();
  assert.equal(sent.length, 3);
  assert.deepEqual(reads.at(-1), {
    p_gateway: binding.gatewayEnvironmentId,
    p_generation: null,
    p_hash: null,
    p_lease: null,
  });
  await jwtVerify(sent[0].token, Buffer.from(originJwks(config, binding.targetAppId).keys[0].k, 'base64url'));
  state.rows = [];
  state.now = 40000;
  await first.renew();
  assert.equal(sent.length, 3);
});

test('untrusted endpoints, missing receipts, identity drift or lost lease prevent preparation', async () => {
  for (const change of [
    { attemptId: randomUUID() },
    { targetAppEnvironmentId: randomUUID() },
    { targetAppId: randomUUID() },
    { gatewayEnvironmentId: randomUUID() },
    { upstreamOrigin: 'https://remote.cn-beijing-vpc.fcapp.run' },
    { fcFunctionName: 'other' },
    { snapshotHash: 'b'.repeat(64) },
    { requestId: randomUUID() },
  ]) {
    const { attempt, binding, scope, sent, worker } = setup();
    Object.assign(binding, change);
    await assert.rejects(worker().prepare([attempt], scope));
    assert.equal(sent.length, 0);
  }
  for (const mode of ['revoked', 'lease', 'trigger']) {
    const { attempt, state, scope, sent, worker } = setup();
    if (mode === 'lease')
      scope.current = async () => {
        throw Error('expired');
      };
    else
      state.afterVerify = () => {
        if (mode === 'trigger') throw Error('drift');
        state.rows = [];
      };
    await assert.rejects(worker().prepare([attempt], scope));
    assert.equal(sent.length, 0);
  }
});

test('background rejects private trigger swaps during verification and never leaks Admin errors', async () => {
  const { state, binding, worker, sent } = setup();
  state.afterVerify = () => {
    binding.attemptId = randomUUID();
  };
  await assert.rejects(worker().renew());
  assert.equal(sent.length, 0);
  state.afterVerify = () => {};
  state.reject = true;
  await assert.rejects(worker().renew(), (error) => !String(error).includes('sensitive'));
  assert.equal(sent.length, 1);
});

test('one origin token covers multiple acknowledged routes but partial readback cannot renew it', async () => {
  const { binding, state, worker, sent } = setup();
  state.rows.unshift({ ...binding, requestId: randomUUID() });
  await worker().renew();
  assert.equal(sent.length, 1);
  state.afterVerify = () => {
    state.rows.shift();
  };
  await assert.rejects(worker().renew());
  assert.equal(sent.length, 1);
});

test('reject competing attempts, mixed snapshots and non-dev private endpoints before provider access', async () => {
  for (const override of [
    { attemptId: randomUUID() },
    { snapshotHash: 'b'.repeat(64) },
    { upstreamOrigin: 'https://remote.cn-beijing-vpc.fcapp.run' },
  ]) {
    const { binding, state, worker, sent } = setup();
    state.rows.push({ ...binding, ...override, requestId: randomUUID() });
    let checked = false;
    state.afterVerify = () => {
      checked = true;
    };
    await assert.rejects(worker().renew());
    assert.equal(checked, false);
    assert.equal(sent.length, 0);
  }
});

for (const mode of ['revoked', 'partial', 'lease', 'unchanged']) {
  test('queued origin is rechecked after the first four uploads: ' + mode, async () => {
    const { state, binding, sent, worker, scope } = setup();
    for (let i = 1; i < 5; i++) {
      state.rows.push({
        ...binding,
        targetAppId: randomUUID(),
        targetAppEnvironmentId: randomUUID(),
        attemptId: randomUUID(),
        requestId: randomUUID(),
        gatewayHost: 'e-' + randomUUID().replaceAll('-', '') + '.gateway.test',
        upstreamOrigin: 'https://fc-' + i + '.cn-hangzhou-vpc.fcapp.run',
      });
    }
    const fifth = state.rows[4];
    if (mode === 'partial') state.rows.push({ ...fifth, requestId: randomUUID() });
    state.afterSend = () => {
      if (sent.length !== 1) return;
      if (mode === 'revoked' || mode === 'partial') state.rows.splice(4, 1);
      if (mode === 'lease')
        scope.current = async () => {
          throw Error('expired');
        };
    };
    if (mode === 'unchanged') {
      await worker().renew();
      assert.equal(sent.length, 5);
    } else {
      await assert.rejects(mode === 'lease' ? worker().prepare(structuredClone(state.rows), scope) : worker().renew());
      assert.equal(sent.length, 4);
      assert.ok(sent.every((body) => body.attemptId !== fifth.attemptId));
    }
  });
}
