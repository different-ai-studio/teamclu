import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { hashKongSnapshot } from '../src/lib/app-api/kong-publisher.js';
import { createApp } from '../src/app.js';
import { createStageOnePublisher } from '../src/lib/app-api/publisher-control-plane.js';
import { seal } from '../src/lib/provisioning/app-secrets.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const environmentId = uuid(1), caller = uuid(2), target = uuid(3), teamId = uuid(4), id = uuid(5), leaseToken = uuid(6);
const serviceId = 'publisher', token = Buffer.alloc(32, 1).toString('base64url');
const base = { environmentId, serviceId };
const lease = { id, generation: 1, leaseToken };
const upstreamOrigin = 'https://function.example.net';
const gatewayHost = 'provider.internal.example.net';
const keyId = `${target}-v1`;
const password = 'distinct-private-caller-password';
const sealEnv = { APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64') };
const env = {
  ...sealEnv,
  APP_API_STAGE_ONE_ENABLED: 'true',
  APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true',
  APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
  APP_API_RUNTIME_SERVICE_ID: serviceId,
  APP_API_RUNTIME_SERVICE_TOKEN: token,
  APP_API_STAGE_ONE_PUBLISHER_INVENTORY: JSON.stringify({ [target]: { gatewayHost, upstreamOrigin } }),
};
const { publicKey: publicKeyPem } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const method = 'GET', path = '/internal/api/v1/items';
const secretKind = `app_api_caller:${environmentId}:${caller}:v1`;
const callerRow = { environmentId, teamId, appId: caller, id, username: `app-${id}`, credentialRevision: 1, secretKind, ciphertext: seal(secretKind, password, sealEnv) };
const routeRow = { teamId, targetAppId: target, fcEndpoint: upstreamOrigin, method, path, callerAppIds: [caller], keyId, publicKeyPem, keyRevision: 1 };
const claim = { ...base, publisherInstance: 'pod-boot-1', leaseSeconds: 30 };

function harness(data: (name: string) => unknown = () => true, settings: NodeJS.ProcessEnv = env) {
  let factoryCalls = 0;
  const rpcCalls: [string, Record<string, unknown>][] = [];
  const stageOnePublisher = createStageOnePublisher(settings, () => {
    factoryCalls++;
    return async (name, args) => { rpcCalls.push([name, args]); return data(name); };
  });
  const app = createApp({
    stageOneManagement: null,
    stageOnePublisher,
    createRepository: () => { throw Error('business repository reached'); },
    createAuthRepository: () => { throw Error('business auth reached'); },
  });
  const request = (operation: string, value: unknown, authorization = `Bearer ${token}`, headers: Record<string, string> = {}) =>
    app.request(`/internal/app-api/stage-one/${operation}`, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json', ...headers },
      body: typeof value === 'string' ? value : JSON.stringify(value),
    });
  return { request, rpcCalls, factoryCalls: () => factoryCalls };
}

test('publisher must be explicitly enabled and valid configuration alone never constructs the service client', async () => {
  for (const settings of [{ ...env, APP_API_STAGE_ONE_PUBLISHER_ENABLED: undefined }, { ...env, APP_API_STAGE_ONE_ENABLED: 'false' }, { ...env, APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'false' }]) {
    const h = harness(undefined, settings);
    assert.equal((await h.request('claim', claim)).status, 404);
    assert.equal(h.factoryCalls(), 0);
  }
  assert.equal(harness().factoryCalls(), 0);
  assert.throws(() => harness(undefined, { ...env, APP_API_STAGE_ONE_PUBLISHER_INVENTORY: JSON.stringify({ [target]: { gatewayHost, upstreamOrigin: upstreamOrigin + '/' } }) }), /inventory/);
});

test('authorization and request shape are enforced before service client construction', async () => {
  const h = harness();
  for (const [body, bearer] of [[claim, 'wrong'], [{ ...claim, environmentId: uuid(99) }, `Bearer ${token}`], [{ ...claim, serviceId: 'other' }, `Bearer ${token}`]] as const) {
    const result = await h.request('claim', body, bearer);
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  for (const invalid of ['{', { ...claim, leaseSeconds: 301 }, { ...claim, args: {} }]) assert.equal((await h.request('claim', invalid)).status, 422);
  assert.equal((await h.request('claim', ' '.repeat(4097))).status, 413);
  assert.equal(h.factoryCalls(), 0);
});

test('claim only returns the internal lease DTO and actions bind it to configured scope', async () => {
  const h = harness(name => {
    if (name.endsWith('_claim')) return [{ id, environment_id: environmentId, generation: 1, lease_token: leaseToken, state: 'running', internal: 'not sent' }];
    if (name.endsWith('_snapshot')) return { routes: [], callers: [] };
    return true;
  });
  const result = await h.request('claim', claim);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { job: { ...lease, environmentId, requiredRoles: ['internal'], mode: 'stage-one-internal' } });
  const snapshotHash = hashKongSnapshot({ mode: 'stage-one-internal', environmentId, generation: 1, routes: [], callers: [] });
  assert.equal((await h.request('prepare', { ...base, ...lease, snapshotHash: 'a'.repeat(64) })).status, 409);
  assert.equal(h.rpcCalls.at(-1)?.[0], 'app_api_stage_one_publisher_snapshot');
  for (const [operation, extra] of [
    ['prepare', { snapshotHash }],
    ['renew', { leaseSeconds: 40 }],
    ['finish', { success: true, snapshotHash }],
    ['finish', { success: false, errorCode: 'READBACK_FAILED' }],
  ] as const) {
    const res = await h.request(operation, { ...base, ...lease, ...extra });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(h.rpcCalls.at(-1)?.[0], `app_api_stage_one_publisher_${operation}`);
    assert.equal(h.rpcCalls.at(-1)?.[1].p_environment_id, environmentId);
    assert.equal(h.rpcCalls.at(-1)?.[1].p_job_id, id);
    assert.equal(h.rpcCalls.at(-1)?.[1].p_generation, 1);
    assert.equal(h.rpcCalls.at(-1)?.[1].p_lease_token, leaseToken);
  }
});

test('snapshot allowlists the projected signer and opens only the joined credential kind', async () => {
  const h = harness(() => ({ routes: [routeRow], callers: [callerRow] }));
  const res = await h.request('snapshot', { ...base, ...lease });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const result = JSON.parse(raw);
  assert.equal(result.snapshot.callers[0].password, password);
  assert.equal(result.snapshot.routes[0].privateKeyPath, `/run/secrets/app-jwt/${keyId}`);
  assert.equal(result.signingKeys[0].publicKeyPem, publicKeyPem);
  assert.ok(/^[a-f0-9]{64}$/.test(result.snapshot.snapshotHash));
  for (const forbidden of ['ciphertext', secretKind, 'PRIVATE KEY', token]) assert.ok(!raw.includes(forbidden));
  for (const [routes, callers] of [
    [[{ ...routeRow, fcEndpoint: upstreamOrigin + '/' }], [callerRow]],
    [[routeRow], [{ ...callerRow, secretKind: 'storage_token' }]],
    [[routeRow], [{ ...callerRow, teamId: uuid(99) }]],
    [[{ ...routeRow, publicKeyPem: 'invalid' }], [callerRow]],
  ]) {
    const unavailable = harness(() => ({ routes, callers }));
    const response = await unavailable.request('snapshot', { ...base, ...lease });
    assert.equal(response.status, 200);
    const empty = await response.json() as typeof result;
    assert.deepEqual([empty.snapshot.routes, empty.snapshot.callers, empty.signingKeys], [[], [], []]);
  }
});

test('stale handles and storage errors are bounded and redacted', async () => {
  for (const [data, status] of [[() => null, 409], [() => { throw Error(token + password); }, 503]] as const) {
    const response = await harness(data).request('snapshot', { ...base, ...lease });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.text();
    assert.ok(!body.includes(token) && !body.includes(password));
  }
  assert.deepEqual(await (await harness(() => []).request('claim', claim)).json(), { job: null });
});

test('eligible caller decryption failures never produce an empty success or allow a pin', async () => {
  for (const [encryptionKey, ciphertext] of [
    [undefined, callerRow.ciphertext],
    ['malformed', callerRow.ciphertext],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY + '?', callerRow.ciphertext],
    [Buffer.alloc(32, 3).toString('base64'), callerRow.ciphertext],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY, 'malformed-ciphertext'],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY, seal(secretKind, '', sealEnv)],
  ] as const) {
    const h = harness(() => ({ routes: [routeRow], callers: [{ ...callerRow, ciphertext }] }),
      { ...env, APP_SECRETS_ENCRYPTION_KEY: encryptionKey });
    for (const operation of ['snapshot', 'prepare']) {
      const body = operation === 'prepare' ? { ...base, ...lease, snapshotHash: 'a'.repeat(64) } : { ...base, ...lease };
      const response = await h.request(operation, body);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { error: 'publisher_unavailable' });
    }
    assert.ok(h.rpcCalls.every(([name]) => name.endsWith('_snapshot')));
  }
  const withdrawal = harness(() => ({ routes: [], callers: [] }), { ...env, APP_SECRETS_ENCRYPTION_KEY: undefined });
  assert.equal((await withdrawal.request('snapshot', { ...base, ...lease })).status, 200);
});

test('App-scoped QA never serves publisher operations even when publisher is enabled', async () => {
  for (const allowlist of [target, '']) {
    const h = harness(undefined, {
      ...env, APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true', APP_API_STAGE_ONE_APP_ALLOWLIST: allowlist,
      APP_API_STAGE_ONE_PUBLISHER_INVENTORY: 'bad',
    });
    for (const operation of ['claim', 'snapshot', 'prepare', 'renew', 'finish']) {
      assert.equal((await h.request(operation, claim)).status, 404);
    }
    assert.equal(h.factoryCalls(), 0);
  }
});

test('explicit scoped publication enrolls only listed participants and rejects broad configuration', async () => {
  const outsider = uuid(99);
  const scopedEnv = {
    ...env,
    APP_API_STAGE_ONE_SCOPED_PUBLISHER_ENABLED: 'true',
    APP_API_STAGE_ONE_APP_ALLOWLIST: [caller, target].join(','),
  };
  for (const allowlist of [undefined, '', 'malformed']) {
    assert.throws(() => harness(undefined, { ...scopedEnv, APP_API_STAGE_ONE_APP_ALLOWLIST: allowlist }), /allowlist|ALLOWLIST/);
  }
  assert.throws(() => harness(undefined, {
    ...scopedEnv,
    APP_API_STAGE_ONE_PUBLISHER_INVENTORY: JSON.stringify({ [outsider]: { gatewayHost, upstreamOrigin } }),
  }), /inventory exceeds/);

  const rows = {
    routes: [{ ...routeRow, callerAppIds: [outsider, caller] }, { ...routeRow, targetAppId: outsider }],
    callers: [callerRow, {
      ...callerRow, id: uuid(98), username: `app-${uuid(98)}`, appId: outsider,
      secretKind: `app_api_caller:${environmentId}:${outsider}:v1`, ciphertext: 'must-not-be-opened',
    }],
  };
  const projection = harness(name => name.endsWith('_snapshot') ? rows : true, scopedEnv);
  const result = await projection.request('snapshot', { ...base, ...lease });
  assert.equal(result.status, 200);
  const { snapshot, signingKeys } = await result.json();
  assert.deepEqual(snapshot.routes.map((route: { callerAppIds: string[] }) => route.callerAppIds), [[caller]]);
  assert.deepEqual(snapshot.callers.map((row: { appId: string }) => row.appId), [caller]);
  assert.deepEqual(signingKeys.map((key: { appId: string }) => key.appId), [target]);
  const prepared = await projection.request('prepare', { ...base, ...lease, snapshotHash: snapshot.snapshotHash });
  assert.equal(prepared.status, 200);
});
