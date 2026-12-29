import * as withdrawals from '../../src/lib/app-api/scoped-admin-withdrawal.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { pruneScopedRoutes } from '../../src/lib/app-api/kong-publication.js';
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
  b = binding('caller'),
  c = binding('caller');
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
const first = route(a, b),
  second = route(a);
const current = async () => {};
type Row = Record<string, any>;
function fixture(...inputs: ScopedRoute[]) {
  const rows = new Map<string, Row>(),
    writes: string[] = [];
  const names = inputs.map((input) => {
    const spec = compileScopedKongRoute(input),
      name = spec.route.name,
      service = { id: id() };
    rows.set('/services/' + name, { ...spec.service, ...service, enabled: true });
    rows.set('/routes/' + name, { ...spec.route, id: id(), service });
    for (const plugin of spec.plugins) {
      const key = id();
      rows.set('/services/' + name + '/plugins/' + key, { ...plugin, id: key, service });
    }
    for (const caller of input.callers) {
      const username = caller.reservationId,
        path = '/consumers/' + username,
        tags = spec.route.tags;
      if (rows.has(path)) continue;
      const consumer = { id: id() };
      rows.set(path, { ...consumer, username, tags });
      for (const kind of ['acls', 'basic-auth']) {
        const key = id();
        rows.set(path + '/' + kind + '/' + key, {
          id: key,
          consumer,
          tags,
          ...(kind === 'acls' ? { group: 'env-' + username } : { username }),
        });
      }
    }
    return name;
  });
  const plugin = (n: number, name: string) =>
    [...rows].find(([p, r]) => p.startsWith('/services/' + names[n] + '/plugins/') && r.name === name)?.[1];
  const options = { dropWrite: false, stale: false };
  const admin = createKongAdminAdapter(
    gatewayEnvironmentId,
    'http://fixture.invalid',
    async (url, init) => {
      const path = new URL(url).pathname;
      if (!init.method || init.method === 'GET') {
        if (rows.has(path)) return Response.json(rows.get(path));
        if (path === '/plugins/enabled')
          return Response.json({ enabled_plugins: ['basic-auth', 'acl', 'kong-upstream-jwt'] });
        if (path.split('/').length === 3) return new Response(null, { status: 404 });
        const data = [...rows]
          .filter(
            ([p]) =>
              p.slice(0, p.lastIndexOf('/')) === path ||
              (['/plugins', '/acls', '/basic-auths'].includes(path) &&
                p.includes((path === '/basic-auths' ? '/basic-auth' : path) + '/')),
          )
          .map(([, row]) => row);
        return Response.json({ data });
      }
      writes.push(init.method + ' ' + path);
      const entry = [...rows].find(([, row]) => row.id === path.split('/').at(-1));
      if (!entry) throw Error('unknown write target');
      if (!options.dropWrite) {
        if (init.method === 'DELETE') rows.delete(entry[0]);
        else if (init.method === 'PATCH') Object.assign(entry[1], JSON.parse(String(init.body)));
        else throw Error('unexpected admission');
      }
      return new Response(null, { status: 204 });
    },
    async () => {
      if (options.stale) throw Error('lease lost');
    },
  );
  return { admin, writes, rows, plugin, names, options };
}

test('paused admission intersects both policies without interrupting the retained caller or its peer route', async () => {
  const { admin, writes, plugin } = fixture(first, second);
  const desired = [{ ...first, callers: [b, c] }, second];
  await pruneScopedRoutes(admin, current, desired);
  assert.deepEqual(plugin(0, 'acl').config.allow, ['env-' + b.reservationId]);
  assert.deepEqual(
    plugin(0, 'kong-upstream-jwt').config.callers.map((r) => r.reservation_id),
    [b.reservationId],
  );
  assert.deepEqual(plugin(1, 'acl').config.allow, ['env-' + a.reservationId]);
  await pruneScopedRoutes(admin, current, desired);
  assert.deepEqual(writes, [
    'PATCH /plugins/' + plugin(0, 'acl').id,
    'PATCH /plugins/' + plugin(0, 'kong-upstream-jwt').id,
  ]);
});

test('exact withdrawal retains an approved peer, removes only unreferenced children then consumer, and retries safely', async () => {
  const { admin, writes, rows, plugin, names } = fixture(first, second);
  const desired = [{ ...first, callers: [b] }];
  await assert.rejects(withdrawals.withdrawScopedBinding(admin, current, [first, second], a));
  assert.deepEqual(writes, []);
  await withdrawals.withdrawScopedBinding(admin, current, desired, a);
  assert.match(rows.get('/routes/' + names[0]).expression, /http.host/);
  assert.match(rows.get('/routes/' + names[1]).expression, /GET.*POST/);
  assert.equal(plugin(1, 'kong-upstream-jwt'), undefined);
  assert.ok(plugin(0, 'kong-upstream-jwt'));
  assert.ok(rows.has('/consumers/' + b.reservationId));
  assert.equal(
    [...rows.keys()].some((path) => path.includes(a.reservationId)),
    false,
  );
  assert.ok(writes.every((w) => !w.startsWith('DELETE /services') && !w.startsWith('DELETE /routes')));
  const count = writes.length;
  await withdrawals.withdrawScopedBinding(admin, current, desired, a);
  await withdrawals.verifyScopedWithdrawal(admin, a);
  assert.equal(writes.length, count);
});
test('retiring a provider unbinds that key after blocking routes, preserving another target on the same consumer', async () => {
  const { admin, writes, rows, plugin } = fixture(first, second);
  await assert.rejects(withdrawals.verifyScopedWithdrawal(admin, first.target));
  await withdrawals.withdrawScopedBinding(admin, current, [second], first.target);
  assert.match(writes[0], /^PATCH \/routes\//);
  assert.equal(plugin(0, 'kong-upstream-jwt'), undefined);
  assert.equal(plugin(1, 'kong-upstream-jwt').config.key_id, second.keyId);
  assert.ok(rows.has('/consumers/' + a.reservationId));
  await withdrawals.verifyScopedWithdrawal(admin, first.target);
});
test('foreign children, alias references, stale lease and unconfirmed writes cannot prove absence', async () => {
  for (const kind of ['foreign', 'alias', 'stale', 'dropped']) {
    const { admin, rows, writes, options } = fixture(second);
    await pruneScopedRoutes(admin, current, []);
    writes.length = 0;
    if (kind === 'foreign') [...rows.values()].find((r) => r.group).tags = [];
    if (kind === 'alias')
      rows.set('/routes/other', {
        service: rows.get('/services/' + compileScopedKongRoute(second).route.name),
        tags: [],
      });
    options.stale = kind === 'stale';
    options.dropWrite = kind === 'dropped';
    await assert.rejects(withdrawals.withdrawScopedBinding(admin, current, [], a));
    assert.ok(rows.has('/consumers/' + a.reservationId));
    if (kind !== 'dropped') assert.deepEqual(writes, []);
  }
});

test('orphan provider inspection cannot mutate a live signer even on the same gateway', async () => {
  const { admin, writes } = fixture(second);
  const orphan = { ...second.target, thumbprint: null };
  await assert.rejects(withdrawals.withdrawScopedBinding(admin, current, [], orphan));
  await withdrawals.withdrawScopedBinding(admin, current, [], { ...orphan, keyId: 'v2-' + id() });
  assert.deepEqual(writes, []);
});

test('a hidden consumer with an absent direct endpoint cannot count as released', async () => {
  const { admin, rows } = fixture();
  rows.set('/consumers/' + id(), { id: id(), username: a.reservationId, tags: [] });
  await assert.rejects(withdrawals.verifyScopedWithdrawal(admin, a));
});

test('old ACL write with missing signer response can resume narrowing without reopening', async () => {
  const { admin, writes, plugin } = fixture(first);
  plugin(0, 'acl').config.allow = ['env-' + b.reservationId];
  await pruneScopedRoutes(admin, current, [{ ...first, callers: [b, c] }]);
  assert.deepEqual(writes, ['PATCH /plugins/' + plugin(0, 'kong-upstream-jwt').id]);
});

test('a provider cannot be confirmed when signer metadata is incomplete', async () => {
  const { admin, plugin } = fixture(second);
  delete plugin(0, 'kong-upstream-jwt').config.key_id;
  delete plugin(0, 'kong-upstream-jwt').config.private_key_location;
  await assert.rejects(withdrawals.verifyScopedWithdrawal(admin, second.target));
});

test('lease loss after the ACL delete leaves a recoverable signer and does not touch the consumer', async () => {
  const { admin, rows, writes, plugin } = fixture(second);
  await pruneScopedRoutes(admin, current, []);
  writes.length = 0;
  await assert.rejects(
    withdrawals.withdrawScopedBinding(
      admin,
      async () => {
        if (writes.length) throw Error('expired');
      },
      [],
      a,
    ),
  );
  assert.equal(writes.length, 1);
  assert.ok(plugin(0, 'kong-upstream-jwt'));
  assert.ok(rows.has('/consumers/' + a.reservationId));
  await withdrawals.withdrawScopedBinding(admin, current, [], a);
  assert.equal(rows.has('/consumers/' + a.reservationId), false);
});

for (const interruption of ['missing signer', 'previous signer']) {
  test('withdraws a stranded ACL after interrupted publication with ' + interruption, async () => {
    const { admin, rows, plugin, names, writes } = fixture(first);
    const signer = plugin(0, 'kong-upstream-jwt')!;
    if (interruption === 'missing signer') {
      rows.delete('/services/' + names[0] + '/plugins/' + signer.id);
      rows.delete('/routes/' + names[0]);
    } else {
      signer.config.callers = signer.config.callers.filter((r) => r.reservation_id === b.reservationId);
      await assert.rejects(admin.checkScopedWithdrawal!(a, current));
      assert.deepEqual(writes, []);
    }
    const before = structuredClone(plugin(0, 'kong-upstream-jwt'));
    await withdrawals.withdrawScopedBinding(admin, current, [], a);
    await withdrawals.verifyScopedWithdrawal(admin, a);
    assert.equal(plugin(0, 'acl'), undefined);
    assert.deepEqual(plugin(0, 'kong-upstream-jwt'), before);
    assert.ok(rows.has('/consumers/' + b.reservationId));
  });
}

for (const binding of [first.target, b]) {
  test('withdraws ' + binding.role + ' from an inert service with ACL ahead of signer', async () => {
    const {admin, rows, plugin} = fixture(first);
    const signer = plugin(0,'kong-upstream-jwt')!;
    signer.config.callers = signer.config.callers.filter((r) => r.reservation_id === b.reservationId);
    await withdrawals.withdrawScopedBinding(admin, current, [], binding);
    await withdrawals.verifyScopedWithdrawal(admin, binding);
    assert.equal(plugin(0,'acl'), undefined);
    assert.equal(plugin(0,'kong-upstream-jwt'), undefined);
    assert.ok(rows.has('/consumers/'+a.reservationId));
  });
}
