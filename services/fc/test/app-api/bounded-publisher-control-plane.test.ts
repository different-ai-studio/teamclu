import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../src/app.js';
import { createBoundedPublisherControlPlane } from '../../src/lib/app-api/bounded-publisher-control-plane.js';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { createStageOnePublisher } from '../../src/lib/app-api/publisher-control-plane.js';
import { seal } from '../../src/lib/provisioning/app-secrets.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const environmentId = uuid(1);
const runId = uuid(2);
const callerAppId = uuid(3);
const targetAppId = uuid(4);
const teamId = uuid(5);
const jobId = uuid(6);
const leaseToken = uuid(7);
const cutoff = '2026-12-26T12:05:00.000Z';
const active = Date.parse('2026-12-26T12:00:00.000Z');
const path = '/internal/api/v1/stage-one-qa';
const origin = 'https://stage-one-origin.test';
const serviceId = 'private-qa-fixture';
const token = Buffer.alloc(32, 1).toString('base64url');
const env = {
  APP_API_STAGE_ONE_ENABLED: 'true',
  APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true',
  APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
  APP_API_RUNTIME_SERVICE_ID: serviceId,
  APP_API_RUNTIME_SERVICE_TOKEN: token,
  APP_API_STAGE_ONE_PUBLISHER_INVENTORY: JSON.stringify({ [targetAppId]: { gatewayHost: 'qa-target.test', upstreamOrigin: origin } }),
  APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
};
const scope = { environmentId, runId, callerAppId, targetAppId, cutoff, generations: [10, 11], method: 'GET', path } as const;
const base = { environmentId, serviceId };
const claim = { ...base, publisherInstance: runId, leaseSeconds: 30 };
const lease = { ...base, id: jobId, generation: 10, leaseToken };
const empty = { routes: [], callers: [] };
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
const secretKind = callerCredentialKind(environmentId, callerAppId);
const source = {
  routes: [{ teamId, targetAppId, fcEndpoint: origin, method: 'GET', path, callerAppIds: [callerAppId],
    keyId: `${targetAppId}-v1`, keyRevision: 1, publicKeyPem: key }],
  callers: [{ environmentId, teamId, appId: callerAppId, id: uuid(8), credentialRevision: 1,
    username: `app-${uuid(8)}`, secretKind, ciphertext: seal(secretKind, 'publisher-fixture-password', env) }],
};

function requestBody(body: unknown, authorization = `Bearer ${token}`): RequestInit {
  return { method: 'POST', headers: { authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function fixtures() {
  const calls: string[] = [];
  let rows: unknown = source;
  let generation = 10;
  let publisherInstance = runId;
  let onRead = () => {};
  const createRpc = () => async (name: string) => {
    const operation = name.slice('app_api_stage_one_publisher_'.length);
    calls.push(operation);
    if (operation === 'claim') return [{
      environment_id: environmentId, app_id: targetAppId, id: jobId, generation,
      lease_token: leaseToken, lease_owner: publisherInstance, state: 'running',
    }];
    if (operation === 'snapshot') {
      onRead();
      return rows;
    }
    return true;
  };
  const feed = createBoundedPublisherControlPlane({ env, scope, createRpc });
  return {
    calls,
    setRows(value: unknown) { rows = value; },
    setClaim(value: number, owner = runId) { generation = value; publisherInstance = owner; },
    onRead(fn: () => void) { onRead = fn; },
    raw(operation: string, init: RequestInit) { return feed.request(`/internal/app-api/stage-one/${operation}`, init); },
    async send(operation: string, body: unknown, authorization?: string) {
      return this.raw(operation, requestBody(body, authorization));
    },
  };
}

test('private feed preserves the wire chain and native RPC order for scoped G1 and G2', async t => {
  t.mock.method(Date, 'now', () => active);
  const f = fixtures();
  for (const generation of [10, 11]) {
    f.setClaim(generation);
    f.setRows(generation === 10 ? source : empty);
    const current = { ...lease, generation };
    assert.deepEqual(await (await f.send('claim', claim)).json(), {
      job: { mode: 'stage-one-internal', requiredRoles: ['internal'], environmentId, id: jobId, generation, leaseToken },
    });
    const snapshotResponse = await f.send('snapshot', current);
    assert.equal(snapshotResponse.status, 200);
    assert.equal(snapshotResponse.headers.get('Cache-Control'), 'no-store');
    const { snapshot, signingKeys } = await snapshotResponse.json();
    assert.equal(snapshot.routes.length, generation === 10 ? 1 : 0);
    assert.equal(signingKeys.length, generation === 10 ? 1 : 0);
    const pin = { ...current, snapshotHash: snapshot.snapshotHash };
    assert.equal((await f.send('finish', { ...pin, success: true })).status, 409);
    assert.equal((await f.send('prepare', pin)).status, 200);
    assert.equal((await f.send('renew', { ...current, leaseSeconds: 30 })).status, 200);
    assert.equal((await f.send('finish', { ...pin, success: true })).status, 200);
  }
  const ops = ['claim', 'snapshot', 'snapshot', 'prepare', 'renew', 'finish'];
  assert.deepEqual(f.calls, [...ops, ...ops]);
});

test('private feed keeps strict bodies, exact identity and acquired lease scope', async t => {
  t.mock.method(Date, 'now', () => active);
  const f = fixtures();
  assert.equal((await f.send('claim', claim, 'Bearer wrong')).status, 401);
  assert.equal((await f.send('claim', { ...claim, environmentId: uuid(9) })).status, 401);
  assert.equal((await f.send('claim', { ...claim, serviceId: 'shared' })).status, 401);
  assert.equal((await f.send('claim', { ...claim, generation: 10 })).status, 422);
  assert.equal((await f.send('claim', { ...claim, publisherInstance: uuid(9) })).status, 409);
  assert.equal((await f.send('snapshot', lease)).status, 409);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.send('claim', claim)).status, 200);
  assert.equal((await f.send('snapshot', { ...lease, generation: 12 })).status, 409);
  assert.equal((await f.send('snapshot', { ...lease, leaseToken: uuid(9) })).status, 409);
  assert.deepEqual(f.calls, ['claim']);
  f.setClaim(12);
  assert.equal((await f.send('claim', claim)).status, 409);
  f.setClaim(10, uuid(9));
  assert.equal((await f.send('claim', claim)).status, 409);
  assert.deepEqual(f.calls, ['claim', 'claim', 'claim']);
});

test('private feed refuses foreign snapshot rows before projection or pin and treats genuine empty G1 as unpublishable', async t => {
  t.mock.method(Date, 'now', () => active);
  const f = fixtures();
  for (const rows of [
    { ...source, routes: [{ ...source.routes[0], targetAppId: uuid(9) }] },
    { ...source, routes: [{ ...source.routes[0], method: 'POST' }] },
    { ...source, routes: [{ ...source.routes[0], path: '/internal/api/v1/other' }] },
    { ...source, routes: [{ ...source.routes[0], fcEndpoint: 'https://other-origin.test' }] },
    { ...source, routes: [{ ...source.routes[0], callerAppIds: [callerAppId, uuid(9)] }] },
    { ...source, callers: [...source.callers, { ...source.callers[0], appId: uuid(9) }] },
  ]) {
    f.setRows(rows);
    assert.equal((await f.send('claim', claim)).status, 200);
    const response = await f.send('snapshot', lease);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'stale_publication' });
    assert.equal((await f.send('prepare', { ...lease, snapshotHash: 'a'.repeat(64) })).status, 409);
    assert.equal((await f.send('finish', { ...lease, success: false, errorCode: 'SNAPSHOT_UNAVAILABLE' })).status, 409);
  }
  f.setRows(empty);
  assert.equal((await f.send('claim', claim)).status, 200);
  const response = await f.send('snapshot', lease);
  assert.equal(response.status, 200);
  const { snapshot, signingKeys } = await response.json();
  assert.deepEqual(snapshot.routes, []);
  assert.deepEqual(snapshot.callers, []);
  assert.deepEqual(signingKeys, []);
  assert.equal((await f.send('prepare', { ...lease, snapshotHash: snapshot.snapshotHash })).status, 409);
  f.setClaim(11);
  f.setRows(source);
  assert.equal((await f.send('claim', claim)).status, 200);
  assert.equal((await f.send('snapshot', { ...lease, generation: 11 })).status, 409);
  assert.deepEqual(new Set(f.calls), new Set(['claim', 'snapshot']));
});

test('private feed issues no fresh RPC after cutoff, including during request parse or prepare snapshot', async t => {
  let clock = active;
  t.mock.method(Date, 'now', () => clock);
  const f = fixtures();
  assert.equal((await f.send('claim', claim)).status, 200);
  const { snapshot } = await (await f.send('snapshot', lease)).json();
  f.onRead(() => { clock = Date.parse(cutoff); });
  const result = await f.send('prepare', { ...lease, snapshotHash: snapshot.snapshotHash });
  assert.equal(result.status, 503);
  assert.deepEqual(f.calls, ['claim', 'snapshot', 'snapshot']);
  assert.equal((await f.send('claim', claim)).status, 401);
  assert.deepEqual(f.calls, ['claim', 'snapshot', 'snapshot']);

  clock = active;
  const init: RequestInit & { duplex: 'half' } = {
    ...requestBody(claim), duplex: 'half',
    body: new ReadableStream({
      pull(controller) {
        clock = Date.parse(cutoff);
        controller.enqueue(new TextEncoder().encode(JSON.stringify(claim)));
        controller.close();
      },
    }),
  };
  assert.equal((await f.raw('claim', init)).status, 503);
  assert.deepEqual(f.calls, ['claim', 'snapshot', 'snapshot']);
});

test('setup requires an explicit bounded window and the default public entry stays inactive', async t => {
  t.mock.method(Date, 'now', () => active);
  const createRpc = () => { throw Error('unexpected RPC'); };
  const shared = { ...env, APP_API_STAGE_ONE_APP_ALLOWLIST: JSON.stringify([callerAppId, targetAppId]) };
  const app = createApp({ stageOnePublisher: createStageOnePublisher(shared, createRpc) } as Parameters<typeof createApp>[0]);
  assert.equal((await app.request('/internal/app-api/stage-one/claim', requestBody(claim))).status, 404);
  const disabled = { ...env, APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'false' };
  assert.throws(() => createBoundedPublisherControlPlane({ scope, env: disabled, createRpc }), /Invalid bounded Stage 1 publisher configuration/);
  assert.throws(() => createBoundedPublisherControlPlane({ scope, env: shared, createRpc }), /Invalid bounded Stage 1 publisher configuration/);
  for (const invalid of [
    { ...scope, cutoff: '2026-12-26T12:12:00.001Z' },
    { ...scope, cutoff: '2026-12-26T12:05:00Z' },
    { ...scope, cutoff: '2026-12-26T12:00:00.000Z' },
    { ...scope, generations: [10, 12] as const },
    { ...scope, environmentId: uuid(9) },
    { ...scope, callerAppId: targetAppId },
    { ...scope, runId: 'shared-publisher' },
    { ...scope, method: 'POST' as 'GET' },
    { ...scope, path: 'incorrect' as typeof path },
  ]) {
    assert.throws(() => createBoundedPublisherControlPlane({ scope: invalid, env, createRpc }), /Invalid bounded Stage 1 publisher configuration/);
  }
});
