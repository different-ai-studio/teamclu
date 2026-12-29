import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { compileScopedKongRoute, type ScopedRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { mergeKongSnapshot } from '../../src/lib/app-api/kong-snapshot.js';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
import {
  hashKongSnapshot,
  prepareKongSnapshot,
  planKongChanges,
  type KongPublicationAdmin,
  pruneLegacyRoutes,
  pruneScopedRoutes,
  publishApprovedKongSnapshot,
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
const legacy = { ...v1, snapshotHash: hashKongSnapshot(v1) };
const scoped = {
  gatewayEnvironmentId: environmentId,
  generation: '2',
  signerVersion: 2 as const,
  routes: [prod, qa],
  callers: [...prod.callers, ...qa.callers].map((binding) => ({ binding, password })),
};

test('same App and path on distinct Hosts retain independent signed routes and credentials', () => {
  const snap = mergeKongSnapshot(legacy, scoped);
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
    mergeKongSnapshot(legacy, {
      ...scoped,
      routes: [qa, prod],
      callers: scoped.callers.map((c) => ({ ...c, password: password + '2' })),
    }).snapshotHash,
    snap.snapshotHash,
  );
  assert.notEqual(
    mergeKongSnapshot(legacy, { ...scoped, routes: [{ ...qa, attemptId: id() }, prod] }).snapshotHash,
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
    assert.throws(() => mergeKongSnapshot(legacy, { ...scoped, ...patch }));
  }
});
test('v1-only delta never withdraws scoped routes', async () => {
  const name = compileScopedKongRoute(prod).route.name;
  const admin = { listManaged: async () => [name] } as unknown as KongPublicationAdmin;
  assert.deepEqual((await planKongChanges(admin, [], [], async () => {})).withdraw, []);
});

test('full Admin readback rejects extra ACL, stale credential, changed signer and active unowned collision', async () => {
  const rows = new Map<string, any>(),
    writes: string[] = [];
  const admin = createKongAdminAdapter(
    environmentId,
    'http://fixture.invalid',
    async (url, init) => {
      const path = new URL(url).pathname;
      const ok = (body: unknown) => Response.json(body);
      if (!init.method || init.method === 'GET') {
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
      }
      writes.push(init.method + ' ' + path);
      const row = { id: id(), ...JSON.parse(String(init.body)) };
      if (init.method === 'PATCH')
        return ok(
          Object.assign(
            [...rows.values()].find((r) => r.id === path.split('/').at(-1)),
            JSON.parse(String(init.body)),
          ),
        );
      if (path.startsWith('/services/')) row.enabled = true;
      if (path.endsWith('/basic-auth')) row.password = 'opaque-' + id();
      if (path.startsWith('/consumers/') && init.method === 'POST')
        row.consumer = { id: rows.get(path.slice(0, path.lastIndexOf('/'))).id };
      rows.set(init.method === 'PUT' ? path : path + '/' + row.id, row);
      return ok(row);
    },
    async () => {},
  );
  const snapshot = mergeKongSnapshot(legacy, scoped);
  const current = async () => {};
  const publish = () =>
    publishApprovedKongSnapshot(snapshot, () => admin, {
      withExclusivePublication: async (_e, _g, run) => run(current),
    });
  const verify = () => verifyKongSnapshot(snapshot, admin, current);
  await publish();
  assert.equal(await verify(), snapshot.snapshotHash);
  writes.length = 0;
  await publish();
  assert.deepEqual(writes, []);
  const prodService = rows.get('/services/' + compileScopedKongRoute(prod).service.name);
  prodService.tls_verify = false;
  await pruneScopedRoutes(admin, current, [prod, qa]);
  assert.equal(writes.length, 1);
  prodService.tls_verify = true;
  await publish();
  writes.length = 0;
  const wider = { ...prod, callers: [...prod.callers, ...qa.callers] };
  await pruneScopedRoutes(admin, current, [wider, qa]);
  assert.deepEqual(writes, [], 'pending additional caller cannot evict current subset');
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
  await pruneScopedRoutes(admin, current, [prod, qa]);
  assert.equal(writes.length, 1);
  assert.match(rows.get('/routes/' + qaName).expression, /GET.*POST/);
  assert.match(rows.get('/routes/' + name).expression, /http.host/);
  await pruneScopedRoutes(admin, current, []);
  assert.equal(writes.length, 2);
  assert.ok(writes.every((w) => w.startsWith('PATCH /routes/')));
});

test('failed post-readback probe compensates only newly opened routes', async () => {
  const desired = mergeKongSnapshot(legacy, scoped);
  const added = compileScopedKongRoute(prod).service.name;
  const { specs, callers } = prepareKongSnapshot(desired);
  const withdrawn: string[] = [];
  const admin: KongPublicationAdmin = {
    environmentId,
    listManaged: async (kind) =>
      kind === 'consumers'
        ? callers.map((c) => c.binding?.reservationId ?? c.appId)
        : specs.map((s) => s.service.name).filter((n) => n !== added),
    readCaller: async () => true,
    readRoute: async () => true,
    readService: async () => true,
    putService: async () => {},
    putRoute: async () => {},
    replaceServicePlugins: async () => {},
    putConsumer: async () => {},
    replaceCallerCredential: async () => {},
    replaceCallerGroups: async () => {},
    verifyInventory: async () => {},
    withdrawRoute: async (name) => {
      withdrawn.push(name);
    },
  };
  await assert.rejects(
    publishApprovedKongSnapshot(
      desired,
      () => admin,
      { withExclusivePublication: async (_e, _g, run) => run(async () => {}) },
      {
        afterReadback: async () => {
          throw Error('probe failed');
        },
      },
    ),
    /probe failed/,
  );
  assert.deepEqual(withdrawn, [added]);
});

test('environment evidence cannot substitute an identically named provider in another environment', async () => {
  const desired = mergeKongSnapshot(legacy, scoped);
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

test('legacy withdrawal pass is independent of scoped admissions and never opens', async () => {
  const desired = mergeKongSnapshot(legacy, scoped);
  const names = prepareKongSnapshot(desired).specs.map((s) => s.route.name);
  const retired = 'tc-app-api-' + 'a'.repeat(24);
  const withdrawn: string[] = [];
  const admin = {
    environmentId,
    listManaged: async () => [...names, retired],
    readService: async () => true,
    readRoute: async () => true,
    withdrawRoute: async (n: string) => {
      withdrawn.push(n);
    },
  } as unknown as KongPublicationAdmin;
  await pruneLegacyRoutes(admin, async () => {}, legacy);
  assert.deepEqual(withdrawn, [retired]);
});

test('known compensation rejection does not prevent withdrawal of other new opens', async () => {
  for (const stale of [false, true]) {
    const desired = mergeKongSnapshot(legacy, scoped);
    const withdrawn: string[] = [];
    const admin: KongPublicationAdmin = {
      environmentId,
      listManaged: async () => [],
      readCaller: async () => true,
      readRoute: async () => true,
      readService: async () => true,
      putService: async () => {},
      putRoute: async () => {},
      replaceServicePlugins: async () => {},
      putConsumer: async () => {},
      replaceCallerCredential: async () => {},
      replaceCallerGroups: async () => {},
      verifyInventory: async () => {},
      withdrawRoute: async (name) => {
        withdrawn.push(name);
        throw Error('rejected');
      },
    };
    const current = async () => {
      if (stale && withdrawn.length) throw Error('stale');
    };
    await assert.rejects(
      publishApprovedKongSnapshot(
        desired,
        () => admin,
        { withExclusivePublication: async (_e, _g, run) => run(current) },
        {
          afterReadback: async () => {
            throw Error('probe failed');
          },
        },
      ),
    );
    assert.equal(withdrawn.length, stale ? 1 : 3);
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
  const snapshot = mergeKongSnapshot(legacy, scoped);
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
  assert.throws(() => mergeKongSnapshot(legacy, {
    ...scoped, routes: [prod, { ...qa, attemptId: prod.attemptId }],
  }));
});
