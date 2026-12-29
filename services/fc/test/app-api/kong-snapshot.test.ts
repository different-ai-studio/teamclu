import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { buildKongSnapshot, readKongInventory } from '../../src/lib/app-api/kong-snapshot.js';
import { hashKongSnapshot } from '../../src/lib/app-api/kong-publication.js';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { seal } from '../../src/lib/provisioning/app-secrets.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const environmentId = uuid(1), caller = uuid(2), target = uuid(3), teamId = uuid(4), id = uuid(5);
const upstreamOrigin = 'https://function.example.net';
const gatewayHost = 'provider.internal.example.net';
const keyId = `${target}-v1`;
const password = 'distinct-private-caller-password';
const sealEnv = { APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64') };
const env = {
  ...sealEnv,
  APP_API_DIRECT_KONG_ENABLED: 'true',
  APP_API_DIRECT_KONG_INVENTORY: JSON.stringify({ [target]: { gatewayHost, upstreamOrigin } }),
};
const { publicKey: publicKeyPem } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const method = 'GET', path = '/internal/api/v1/items';
const secretKind = `app_api_caller:${environmentId}:${caller}:v1`;
const callerRow = { environmentId, teamId, appId: caller, id, username: `app-${id}`, credentialRevision: 1, secretKind, ciphertext: seal(secretKind, password, sealEnv) };
const routeRow = { teamId, targetAppId: target, fcEndpoint: upstreamOrigin, method, path, callerAppIds: [caller], keyId, publicKeyPem, keyRevision: 1 };
const inventory = readKongInventory(env, environmentId);
const allowlist = new Set([caller, target]);

test('snapshot allowlists the projected signer and opens only the joined credential kind', () => {
  const result = buildKongSnapshot(environmentId, 1, { routes: [routeRow], callers: [callerRow] }, inventory, env, allowlist);
  const raw = JSON.stringify(result);
  assert.equal(result.snapshot.callers[0].password, password);
  assert.equal(result.snapshot.routes[0].privateKeyPath, `/run/secrets/app-jwt/${keyId}`);
  assert.equal(result.signingKeys[0].publicKeyPem, publicKeyPem);
  assert.ok(/^[a-f0-9]{64}$/.test(result.snapshot.snapshotHash));
  for (const forbidden of ['ciphertext', secretKind, 'PRIVATE KEY']) assert.ok(!raw.includes(forbidden));
  for (const [routes, callers] of [
    [[{ ...routeRow, fcEndpoint: upstreamOrigin + '/' }], [callerRow]],
    [[routeRow], [{ ...callerRow, secretKind: 'storage_token' }]],
    [[routeRow], [{ ...callerRow, teamId: uuid(99) }]],
    [[{ ...routeRow, publicKeyPem: 'invalid' }], [callerRow]],
  ]) {
    const empty = buildKongSnapshot(environmentId, 1, { routes, callers }, inventory, env, allowlist);
    assert.deepEqual([empty.snapshot.routes, empty.snapshot.callers, empty.signingKeys], [[], [], []]);
  }
});

test('eligible caller decryption failures reject the snapshot while empty withdrawals need no key', () => {
  for (const [encryptionKey, ciphertext] of [
    [undefined, callerRow.ciphertext],
    ['malformed', callerRow.ciphertext],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY + '?', callerRow.ciphertext],
    [Buffer.alloc(32, 3).toString('base64'), callerRow.ciphertext],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY, 'malformed-ciphertext'],
    [sealEnv.APP_SECRETS_ENCRYPTION_KEY, seal(secretKind, '', sealEnv)],
  ] as const) {
    const rows = { routes: [routeRow], callers: [{ ...callerRow, ciphertext }] };
    assert.throws(() => buildKongSnapshot(environmentId, 1, rows, inventory, { ...env, APP_SECRETS_ENCRYPTION_KEY: encryptionKey }, allowlist));
  }
  const empty = buildKongSnapshot(environmentId, 1, { routes: [], callers: [] }, inventory, {}, allowlist);
  assert.deepEqual(empty.snapshot.routes, []);
});

test('direct routes bind the FC origin plugin in the receipt and ignore out-of-scope ciphertext', () => {
  const outsider = uuid(99);
  const rows = {
    routes: [{ ...routeRow, callerAppIds: [caller, outsider] }],
    callers: [callerRow, { ...callerRow, appId: outsider, id: uuid(90), ciphertext: 'invalid' }],
  };
  const snapshot = buildKongSnapshot(environmentId, 1, rows, inventory, env, allowlist).snapshot;
  assert.deepEqual(snapshot.routes[0].callerAppIds, [caller]);
  assert.deepEqual(snapshot.callers.map(c => c.appId), [caller]);
  assert.notEqual(snapshot.snapshotHash, hashKongSnapshot({
    ...snapshot, routes: snapshot.routes.map(({ fcOriginAuth, ...route }) => route),
  }));
  const spec = compileKongRoute(snapshot.routes[0]);
  assert.deepEqual(spec.plugins.find(p => p.name === 'teamclu-fc-origin')?.config, {});
  assert.ok(!JSON.stringify(spec).includes(password));
});

test('default snapshot rejects a cross-team grant before opening any mixed credential', () => {
  const outsider = uuid(99);
  const scope = { registry: new Map([[target, { teamId, callerAppIds: [caller, outsider] }]]) };
  const rows = {
    routes: [{ ...routeRow, callerAppIds: [caller, outsider] }],
    callers: [callerRow, { ...callerRow, appId: outsider, teamId: uuid(90), ciphertext: 'invalid' }],
  };
  assert.throws(() => buildKongSnapshot(environmentId, 1, rows, inventory, {}, scope), /registry scope/i);
});

test('scoped caller opens only the joined ID and application environment, corruption aborts publication', async () => {
  const { sealV2 } = await import('../../src/lib/provisioning/environment-secrets.js');
  const appEnvironmentId = uuid(8), secretId = uuid(9);
  const row = { ...callerRow, appEnvironmentId, secretId, encryptionVersion: 2,
    ciphertext: sealV2({ appId: caller, appEnvironmentId, kind: secretKind }, secretId, password, sealEnv) };
  const publish = patch => buildKongSnapshot(environmentId, 1, {
    routes: [routeRow], callers: [{ ...row, ...patch }],
  }, inventory, env, allowlist);
  assert.ok(publish({}).snapshot.callers[0].password === password);
  for (const patch of [{ secretId: id }, { appEnvironmentId: environmentId }, { encryptionVersion: 3 },
    { ciphertext: callerRow.ciphertext }, { secretKind: 'storage_token' }]) assert.throws(() => publish(patch));
});

test('legacy source refuses mixed rows before filtering or opening credentials', () => {
  for (const patch of [{version:2}, {targetAppEnvironmentId:uuid(44)}, {routeId:uuid(44)}, {callerAppEnvironmentId:uuid(44)}, {target_app_environment_id:uuid(44)}]) {
    assert.throws(()=>buildKongSnapshot(environmentId,1,{routes:[{...routeRow,...patch}],callers:[callerRow]},inventory,env,allowlist));
  }
});

test('legacy credentials cannot silently consume scoped aliases',()=>{
  for (const patch of [{reservation_id:id},{callerAppEnvironmentId:uuid(8)},{gateway_environment_id:environmentId}]) {
    assert.throws(()=>buildKongSnapshot(environmentId,1,{routes:[routeRow],callers:[{...callerRow,...patch}]},inventory,env,allowlist));
  }
});
