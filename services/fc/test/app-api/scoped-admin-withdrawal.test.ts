import { verifyScopedWithdrawal } from '../../src/lib/app-api/scoped-admin-withdrawal.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { compileScopedKongRoute, type ScopedRoute } from '../../src/lib/app-api/kong-route-spec.js';
import type { ScopedBinding } from '../../src/lib/app-api/scoped-bindings.js';

const gatewayEnvironmentId = id(),
  teamId = id();
function binding(role: ScopedBinding['role']): ScopedBinding {
  return {
    role,
    gatewayEnvironmentId,
    teamId,
    appId: id(),
    appEnvironmentId: id(),
    reservationId: id(),
    revision: 1,
    ...(role === 'caller' ? { secretId: id() } : { keyId: 'v2-' + id(), thumbprint: 't'.repeat(43) }),
  };
}
const a = binding('caller'),
  b = binding('caller');
function route(...callers: ScopedBinding[]): ScopedRoute {
  const target = binding('provider');
  return {
    version: 2,
    target,
    callers,
    routeId: id(),
    attemptId: id(),
    keyId: target.keyId!,
    bindingVersion: '1',
    gatewayHost: 'e-' + id().replaceAll('-', '') + '.gateway.internal',
    upstreamOrigin: 'https://f-' + id() + '.cn-hangzhou-vpc.fcapp.run',
    method: 'POST',
    path: '/internal/api/v1/orders',
  };
}
const first = route(a);
const peer = route(b);
type Row = Record<string, any>;

function fixture(t: TestContext) {
  const writes: string[] = [];
  t.after(() => assert.deepEqual(writes, []));
  const inventory = new Map<string, Row[]>([
    ['/plugins', []], ['/consumers', []], ['/acls', []], ['/basic-auths', []],
  ]);
  const direct = '/consumers/' + a.reservationId;
  let consumer: Row | undefined;
  const admin = createKongAdminAdapter(gatewayEnvironmentId, 'http://fixture.invalid', async (url, init) => {
    const path = new URL(url).pathname;
    if ((init.method ?? 'GET') !== 'GET' || init.body != null) {
      writes.push(path);
      throw Error('unexpected write');
    }
    if (path === direct) return consumer ? Response.json(consumer) : new Response(null, { status: 404 });
    if (!inventory.has(path)) throw Error('unexpected inventory read: ' + path);
    return Response.json({ data: inventory.get(path) });
  });
  const spec = compileScopedKongRoute(first);
  const residual = (name: string) => {
    const row = { ...spec.plugins.find(p => p.name === name)!, id: id(), service: { id: id() } };
    inventory.get('/plugins')!.push(row);
    return row.config;
  };
  return {
    admin, inventory, residual,
    addConsumer() {
      consumer = { id: id(), username: a.reservationId, tags: spec.route.tags };
      inventory.get('/consumers')!.push(consumer);
    },
  };
}

test('complete empty inventory proves withdrawal for both roles', async t => {
  const { admin } = fixture(t);
  await verifyScopedWithdrawal(admin, a);
  await verifyScopedWithdrawal(admin, first.target);
});

test('missing global ACL inventory cannot prove caller withdrawal', async t => {
  const { admin, inventory } = fixture(t);
  inventory.delete('/acls');
  await assert.rejects(verifyScopedWithdrawal(admin, a));
});

test('absence is confirmed only for the requested binding, preserving unrelated live peers', async t => {
  const { admin, inventory } = fixture(t);
  const service = { id: id() };
  inventory.set('/plugins', compileScopedKongRoute(peer).plugins.map(p => ({ ...p, id: id(), service })));
  inventory.set('/consumers', [{ id: id(), username: b.reservationId }]);
  inventory.set('/acls', [{ group: 'env-' + b.reservationId }]);
  inventory.set('/basic-auths', [{ username: b.reservationId }]);
  await verifyScopedWithdrawal(admin, a);
  await verifyScopedWithdrawal(admin, first.target);
  await assert.rejects(verifyScopedWithdrawal(admin, peer.target));
});

test('direct consumer remains a dependency even after all plugins are gone', async t => {
  const { admin, addConsumer } = fixture(t);
  addConsumer();
  await assert.rejects(verifyScopedWithdrawal(admin, a));
});

for (const field of ['username', 'id']) {
  test('hidden consumer matched by ' + field + ' prevents withdrawal despite a direct 404', async t => {
    const { admin, inventory } = fixture(t);
    inventory.set('/consumers', [{ id: id(), username: id(), [field]: a.reservationId }]);
    await assert.rejects(verifyScopedWithdrawal(admin, a));
  });
}

for (const [path, row] of [
  ['/acls', { group: 'env-' + a.reservationId }],
  ['/basic-auths', { username: a.reservationId }],
] as const) {
  test('orphan ' + path + ' prevents withdrawal without a visible consumer', async t => {
    const { admin, inventory } = fixture(t);
    inventory.set(path, [{ id: id(), consumer: { id: id() }, ...row }]);
    await assert.rejects(verifyScopedWithdrawal(admin, a));
  });
}

for (const policy of ['allow', 'deny']) {
  test('stranded ACL ' + policy + ' without a signer still references the caller', async t => {
    const { admin, residual } = fixture(t);
    const acl = residual('acl');
    delete acl.allow;
    acl[policy] = ['env-' + a.reservationId];
    await assert.rejects(verifyScopedWithdrawal(admin, a));
  });
}

test('residual signer alone blocks caller and provider withdrawal, including unconfirmed keys', async t => {
  const { admin, residual } = fixture(t);
  residual('kong-upstream-jwt');
  await assert.rejects(verifyScopedWithdrawal(admin, a));
  await assert.rejects(verifyScopedWithdrawal(admin, first.target));
  await assert.rejects(verifyScopedWithdrawal(admin, { ...first.target, thumbprint: null }));
});

for (const field of ['key_id', 'private_key_location', 'callers']) {
  test('incomplete signer ' + field + ' cannot establish absence', async t => {
    const { admin, residual } = fixture(t);
    delete residual('kong-upstream-jwt')[field];
    await assert.rejects(verifyScopedWithdrawal(admin, b));
    if (field !== 'callers') await assert.rejects(verifyScopedWithdrawal(admin, peer.target));
  });
}

test('cross-gateway evidence and invalid binding credentials cannot prove withdrawal', async t => {
  const { admin } = fixture(t);
  await assert.rejects(verifyScopedWithdrawal(admin, { ...a, gatewayEnvironmentId: id() }));
  await assert.rejects(verifyScopedWithdrawal(admin, { ...a, secretId: null }));
  await assert.rejects(verifyScopedWithdrawal(admin, { ...first.target, keyId: 'invalid' }));
});
