import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID as id } from 'node:crypto';
import { SCOPED_TAG, compileScopedKongRoute, type ScopedRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { appJwtSigningKey, environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';
import {
  hashKongSnapshot,
  prepareKongSnapshot,
  type ScopedInventory,
  type KongPublicationAdmin,
  verifyKongSnapshot,
} from '../../src/lib/app-api/kong-publication.js';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { verifyGateways, verifyScopedGateway } from '../../src/lib/app-environments/api.js';

const environmentId = id(),
  teamId = id(),
  caller = id(),
  provider = id(),
  credential = id(),
  password = 'test-credential-only-00000';
function route(label: string): ScopedRoute {
  const common = { gatewayEnvironmentId: environmentId, teamId, revision: 1 };
  const keyId = 'v2-' + id();
  return {
    version: 2,
    routeId: id(),
    bindingVersion: '9007199254740993',
    keyId,
    attemptId: id(),
    gatewayHost: 'e-' + id().replaceAll('-', '') + '.gateway.internal',
    upstreamOrigin: 'https://' + label + '.cn-hangzhou-vpc.fcapp.run',
    method: 'GET',
    path: '/internal/api/v1/items',
    target: {
      ...common,
      role: 'provider',
      appId: provider,
      appEnvironmentId: id(),
      reservationId: id(),
      keyId,
      thumbprint: 'x'.repeat(43),
    },
    callers: [
      { ...common, role: 'caller', appId: caller, appEnvironmentId: id(), reservationId: id(), secretId: id() },
    ],
  };
}
const prod = route('prod'),
  qa = route('qa');
const v1 = {
  mode: 'stage-one-internal' as const,
  environmentId,
  generation: 2,
  routes: [
    {
      environmentId,
      teamId,
      targetAppId: provider,
      gatewayHost: 'legacy.gateway.internal',
      upstreamOrigin: 'https://legacy.example.net',
      method: qa.method,
      path: qa.path,
      callerAppIds: [caller],
      ...appJwtSigningKey(provider),
    },
  ],
  callers: [
    {
      environmentId,
      teamId,
      appId: caller,
      id: credential,
      username: 'app-' + credential,
      password,
      credentialRevision: 1,
    },
  ],
};
const scoped = {
  gatewayEnvironmentId: environmentId,
  generation: '2',
  signerVersion: 2 as const,
  routes: [prod, qa],
  callers: [...prod.callers, ...qa.callers].map((binding) => ({ binding, password })),
};

function historicalSnapshot(inventory: ScopedInventory) {
  const snapshot = { ...v1, scoped: inventory };
  const result = { ...snapshot, snapshotHash: hashKongSnapshot(snapshot) };
  prepareKongSnapshot(result);
  return result;
}

test('same App and path on distinct Hosts retain independent signed routes and credentials', () => {
  const snap = historicalSnapshot(scoped);
  const { specs, callers } = prepareKongSnapshot(snap);
  assert.equal(specs.length, 3);
  assert.equal(callers.length, 3);
  for (const row of [prod, qa]) {
    const spec = specs.find((s) => s.route.expression.includes(row.gatewayHost))!;
    const plugin = (n: string) => spec.plugins.find((p) => p.name === n)!.config;
    assert.deepEqual(plugin('acl').allow, ['env-' + row.callers[0].reservationId]);
    assert.equal(plugin('basic-auth').hide_credentials, true);
    assert.deepEqual(plugin('teamclu-fc-origin'), {
      environmentId, targetAppId: provider, originHost: new URL(row.upstreamOrigin).hostname, attemptId: row.attemptId,
    });
    assert.equal(plugin('kong-upstream-jwt').target_app_environment_id, row.target.appEnvironmentId);
    assert.equal(plugin('kong-upstream-jwt').version, 2);
    assert.equal(JSON.stringify(spec).includes(password), false);
  }
  assert.equal(
    historicalSnapshot({
      ...scoped,
      routes: [qa, prod],
      callers: scoped.callers.map((c) => ({ ...c, password: password + '2' })),
    }).snapshotHash,
    snap.snapshotHash,
  );
  assert.notEqual(
    historicalSnapshot({ ...scoped, routes: [{ ...qa, attemptId: id() }, prod] }).snapshotHash,
    snap.snapshotHash,
  );
});
test('refuse downgrade, ambiguous ownership, stale evidence and incomplete credentials', () => {
  for (const patch of [
    { version: undefined },
    { path: qa.path + '/' },
    { upstreamOrigin: 'https://outside.invalid' },
    { gatewayHost: 'outside.invalid' },
    { bindingVersion: '01' },
    { keyId: prod.keyId },
    { callers: [] },
  ]) {
    assert.throws(() => compileScopedKongRoute({ ...qa, ...patch } as ScopedRoute));
  }
  for (const patch of [
    { generation: '1' },
    { gatewayEnvironmentId: id() },
    { callers: [] },
    { routes: [prod, prod] },
    { routes: [prod, { ...qa, gatewayHost: prod.gatewayHost }] },
    { routes: [prod, { ...qa, target: { ...qa.target, appEnvironmentId: prod.target.appEnvironmentId } }] },
    { callers: scoped.callers.map((c) => ({ ...c, binding: { ...c.binding, secretId: id() } })) },
    { routes: [prod, { ...qa, callers: [{ ...qa.callers[0], reservationId: caller }] }] },
  ]) {
    assert.throws(() => historicalSnapshot({ ...scoped, ...patch }));
  }
});
test('full Admin readback rejects extra ACL, stale credential, changed signer and active unowned collision', async () => {
  const rows = new Map<string, any>();
  const admin = createKongAdminAdapter(
    environmentId,
    'http://fixture.invalid',
    async (url, init) => {
      const path = new URL(url).pathname;
      const ok = (body: unknown) => Response.json(body);
      assert.equal(init.method ?? 'GET', 'GET');
      assert.equal(init.body, undefined);
      if (rows.has(path)) return ok(rows.get(path));
      if (path === '/acls')
        return ok({ data: [...rows].filter(([p]) => p.includes('/acls/')).map(([, row]) => row) });
      if (path.split('/').length !== 3)
        return ok({
          data: [...rows]
            .filter(([p]) => p.startsWith(path + '/') && p.slice(path.length + 1).indexOf('/') < 0)
            .map(([, row]) => row),
        });
      return new Response(null, { status: 404 });
    },
  );
  const snapshot = historicalSnapshot(scoped);
  const current = async () => {};
  // Recreate historical Admin responses locally without a writer.
  const { specs, callers } = prepareKongSnapshot(snapshot);
  for (const spec of specs) {
    const service = { id: id() };
    const base = '/services/' + spec.service.name;
    rows.set(base, { ...spec.service, ...service, enabled: true });
    rows.set('/routes/' + spec.route.name, { ...spec.route, id: id(), service });
    for (const plugin of spec.plugins) {
      const key = id();
      rows.set(base + '/plugins/' + key, { ...plugin, id: key, service });
    }
  }
  for (const c of callers) {
    const consumer = { id: id() };
    const tags = [...environmentOwnerTags(environmentId), ...(c.binding ? [SCOPED_TAG] : [])];
    const username = c.binding?.reservationId ?? c.appId;
    const base = '/consumers/' + username;
    rows.set(base, { username, ...consumer, tags });
    const cred = { id: id(), password: 'opaque-' + id(), username: c.username, tags, consumer };
    rows.set(base + '/basic-auth/' + cred.id, cred);
    const receipt = createHmac('sha256', c.password).update(JSON.stringify([
      environmentId, c.teamId, c.appId, c.credentialRevision, c.username, cred.id, cred.password,
      ...(c.binding ? [c.binding.appEnvironmentId, c.binding.secretId, c.binding.reservationId] : []),
    ])).digest('hex');
    const key = id();
    rows.set(base + '/acls/' + key, { id: key, consumer, group: (c.binding ? 'env-' : 'app-') + username,
      tags: [...tags, 'tc-receipt-' + receipt] });
  }
  const verify = () => verifyKongSnapshot(snapshot, admin, current);
  assert.equal(await verify(), snapshot.snapshotHash);
  const prodService = rows.get('/services/' + compileScopedKongRoute(prod).service.name);
  prodService.tls_verify = false;
  await assert.rejects(verify());
  prodService.tls_verify = true;
  const name = compileScopedKongRoute(prod).service.name;
  const qaName = compileScopedKongRoute(qa).service.name;
  const group = 'env-' + qa.callers[0].reservationId;
  rows.set('/acls/extra', { group, consumer: { id: id() }, tags: [] });
  await assert.rejects(verify());
  rows.delete('/acls/extra');
  rows.set('/routes/foreign', { ...rows.get('/routes/' + name), name: 'foreign', tags: [] });
  await assert.rejects(verify());
  rows.delete('/routes/foreign');
  const cred = [...rows.values()].find((r) => r.username === qa.callers[0].reservationId && r.password);
  const old = cred.password;
  cred.password = 'changed';
  await assert.rejects(verify());
  cred.password = old;
  const jwt = [...rows].find(
    ([p, r]) => p.startsWith('/services/' + name + '/plugins/') && r.name === 'kong-upstream-jwt',
  )![1];
  jwt.config.version = 1;
  await assert.rejects(verify());
  jwt.config.version = 2;
  const acl = [...rows].find(
    ([p, r]) => p.startsWith('/services/' + qaName + '/plugins/') && r.name === 'acl',
  )![1];
  acl.config.allow.push('env-' + prod.callers[0].reservationId);
  await assert.rejects(verify());
  acl.config.allow.pop();
  assert.equal(await verify(), snapshot.snapshotHash);
});

test('environment evidence cannot substitute an identically named provider in another environment', async () => {
  const desired = historicalSnapshot(scoped);
  const admin = {
    environmentId,
    verifyInventory: async () => {},
    readService: async () => true,
    readRoute: async () => true,
    readCaller: async () => true,
  } as unknown as KongPublicationAdmin;
  const evidence = {
    gatewayEnvironmentId: environmentId,
    generation: '2',
    snapshotHash: desired.snapshotHash,
    routes: [qa, prod],
  };
  assert.equal(await verifyScopedGateway(evidence, desired, admin, async () => {}), desired.snapshotHash);
  for (const patch of [
    { generation: '1' },
    { routes: [prod] },
    { routes: [{ ...qa, target: prod.target }, prod] },
    { routes: [{ ...qa, callers: prod.callers }, prod] },
    { routes: [{ ...qa, attemptId: id() }, prod] },
  ]) {
    await assert.rejects(verifyScopedGateway({ ...evidence, ...patch }, desired, admin, async () => {}));
  }
});

test('mixed dev gateway validates both inventories in a single reader', async (t) => {
  const { DEV_KONG_ADMIN_ORIGIN } = await import('../../src/lib/app-api/direct-kong-admin.js');
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  process.env = {
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_SCOPED_KONG_ENABLED: 'true',
    APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
    APP_API_DIRECT_KONG_ADMIN_ORIGIN: DEV_KONG_ADMIN_ORIGIN,
  };
  const snapshot = historicalSnapshot(scoped);
  const evidence = {
    gatewayEnvironmentId: environmentId,
    generation: '2',
    snapshotHash: snapshot.snapshotHash,
    routes: [qa, prod],
  };
  const rows = [
    {
      appId: caller,
      appIds: [caller, provider].sort(),
      state: 'ready' as const,
      revision: 'a'.repeat(64),
      staged: false,
      gateways: [environmentId],
      edges: [
        {
          gatewayId: environmentId,
          routeId: id(),
          providerAppId: provider,
          enabled: true,
          actual: [caller],
          intended: [caller],
          method: qa.method,
          path: qa.path,
        },
      ],
    },
  ];
  let reads = 0;
  const admin = {
    environmentId,
    verifyInventory: async () => {},
    readService: async () => true,
    readRoute: async () => {
      reads++;
      return true;
    },
    readCaller: async () => true,
  } as unknown as KongPublicationAdmin;
  const mixed = { snapshot, evidence, current: async () => {} };
  await verifyGateways('dev', rows, mixed, admin);
  assert.equal(reads, 3);
  await assert.rejects(verifyGateways('dev', [{ ...rows[0], edges: [] }], mixed, admin));
  await assert.rejects(verifyGateways('dev', rows, { ...mixed, evidence: { ...evidence, routes: [qa] } }, admin));
  await assert.rejects(verifyGateways('prod', rows, mixed, admin));
});

test('one serving attempt cannot identify two application environments', () => {
  assert.throws(() => historicalSnapshot({
    ...scoped, routes: [prod, { ...qa, attemptId: prod.attemptId }],
  }));
});
