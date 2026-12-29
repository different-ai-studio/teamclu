import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareApiGrantInTransaction, resolveApiGrantInTransaction } from '../../src/lib/app-api/environment-transaction.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const input = {
  callerAppId: id(2), callerAppEnvironmentId: id(12),
  targetAppId: id(1), targetAppEnvironmentId: id(11),
  operationId: id(3), method: 'GET', path: '/internal/api/v1/orders',
};

function fixture(request = input) {
  const caller = {
    appId: request.callerAppId, appEnvironmentId: request.callerAppEnvironmentId, teamId: id(4),
    effectiveRole: 'none', lifecycle: 'active', frozen: false, protected: true,
    bindingRevision: '1', generation: '0', currentDeploymentId: null as string | null,
    gatewayEnvironmentIds: [] as string[],
  };
  const target = { ...caller, appId: request.targetAppId, appEnvironmentId: request.targetAppEnvironmentId,
    effectiveRole: 'admin', protected: false, gatewayEnvironmentIds: [] as string[] };
  const scope = {
    ...request, teamId: id(4), gatewayEnvironmentId: id(5), routeId: id(7), bindingVersion: 1, documentId: id(8), documentVersion: 1,
    callerRevision: JSON.stringify([1, caller.appId, caller.appEnvironmentId, '1', '0', null]),
    targetRevision: JSON.stringify([1, target.appId, target.appEnvironmentId, '1', '0', null]),
    callerBindingRevision: '1', targetBindingRevision: '1', callerGeneration: '0', targetGeneration: '0',
    callerDeploymentId: null, targetDeploymentId: null, gatewaysReady: false,
  };
  let locked = false;
  const rows = [{ scope }];
  const tx = {
    actorId: id(8), teamId: id(4),
    async query(sql: string, values: unknown[]) {
      if (sql.includes('lock_environment_snapshots')) {
        assert.deepEqual(values, [[caller.appId, target.appId], [caller.appEnvironmentId, target.appEnvironmentId]]);
        locked = true;
        return { rows: [] };
      }
      assert.ok(locked);
      if (sql.includes('app_api_resolve_environment_edge')) {
        assert.deepEqual(values, [id(8), caller.appId, caller.appEnvironmentId, target.appId,
          target.appEnvironmentId, id(3), 'GET', '/internal/api/v1/orders']);
        return { rows };
      }
      assert.match(sql, /read_environment_snapshot/);
      const env = values[2] === caller.appEnvironmentId ? caller : target;
      assert.deepEqual(values, [id(8), env.appId, env.appEnvironmentId]);
      const revision = JSON.stringify([1, env.appId, env.appEnvironmentId, env.bindingRevision,
        env.generation, env.currentDeploymentId]);
      return { rows: [{ snapshot: { ...env, revision } }] };
    },
  };
  return { tx, caller, target, scope, rows };
}

test('first grant locks both scopes and uses only SQL eligibility before deployment or enrollment', async () => {
  const { tx, scope } = fixture();
  const spoofed = { ...input, gatewayEnvironmentId: id(6), gatewaysReady: true };
  const edge = await resolveApiGrantInTransaction(tx, spoofed);
  assert.deepEqual(edge, scope);
  assert.ok(Object.isFrozen(edge));
  assert.deepEqual(await resolveApiGrantInTransaction(tx, input, edge), edge);
});

test('same App with two environment IDs keeps distinct roles and gateway associations', async () => {
  const request = { ...input, callerAppId: id(1) };
  const { tx, caller, target, scope } = fixture(request);
  caller.gatewayEnvironmentIds.push(id(5));
  target.gatewayEnvironmentIds.push(id(6));
  assert.equal((await resolveApiGrantInTransaction(tx, request)).gatewaysReady, false);
  target.gatewayEnvironmentIds.unshift(id(5));
  await assert.rejects(resolveApiGrantInTransaction(tx, request), { statusCode: 409 });
  scope.gatewaysReady = true;
  assert.equal((await resolveApiGrantInTransaction(tx, request)).gatewaysReady, true);
});

test('ready associations cannot substitute for missing or ambiguous SQL eligibility', async () => {
  const { tx, rows, caller, target, scope } = fixture();
  caller.gatewayEnvironmentIds.push(id(5));
  target.gatewayEnvironmentIds.push(id(5));
  scope.gatewaysReady = true;
  rows.pop();
  await assert.rejects(resolveApiGrantInTransaction(tx, input), { statusCode: 409 });
  rows.push({ scope }, { scope: { ...scope, gatewayEnvironmentId: id(6) } });
  await assert.rejects(resolveApiGrantInTransaction(tx, input), { statusCode: 409 });
});

for (const side of ['caller', 'target'] as const) {
  test(`${side} B1 revision, deployment, lifecycle and ownership must still match`, async () => {
    for (const patch of [{ generation: '1' }, { bindingRevision: '2' }, { currentDeploymentId: id(99) },
      { lifecycle: 'recycled' }, { frozen: true }, { teamId: id(99) }]) {
      const data = fixture();
      Object.assign(data[side], patch);
      await assert.rejects(resolveApiGrantInTransaction(data.tx, input),
        { statusCode: 'teamId' in patch ? 404 : 409 });
    }
  });
}

test('checks current target admin and protection even if SQL returns the original scope', async () => {
  const { tx, target } = fixture();
  const previous = await resolveApiGrantInTransaction(tx, input);
  target.effectiveRole = 'write';
  await assert.rejects(resolveApiGrantInTransaction(tx, input, previous), { statusCode: 403 });
  target.effectiveRole = 'admin';
  target.protected = true;
  await assert.rejects(resolveApiGrantInTransaction(tx, input, previous), { statusCode: 409 });
});

test('rejects mismatched SQL assignment, method, literal path, or invalid binding', async () => {
  for (const patch of [{ method: 'PUT' }, { path: '/internal/api/v1/orders/' }, { operationId: id(9) },
    { callerAppId: id(9) }, { targetAppEnvironmentId: id(9) }, { bindingVersion: 0 },
    { targetBindingRevision: '2' }, { callerGeneration: '1' }, { targetDeploymentId: id(9) }]) {
    const { tx, scope } = fixture();
    Object.assign(scope, patch);
    await assert.rejects(resolveApiGrantInTransaction(tx, input), { statusCode: 409 });
  }
});

test('a different valid route, binding or sole gateway invalidates the previous grant', async () => {
  for (const patch of [{ routeId: id(9) }, { bindingVersion: 2 }, { gatewayEnvironmentId: id(6) }]) {
    const { tx, scope } = fixture();
    const previous = await resolveApiGrantInTransaction(tx, input);
    Object.assign(scope, patch);
    await assert.rejects(resolveApiGrantInTransaction(tx, input, previous), { statusCode: 409 });
  }
});

test('a fresh B1 and SQL result cannot authorize a request pinned to an earlier deployment', async () => {
  const { tx, caller, scope } = fixture();
  const previous = await resolveApiGrantInTransaction(tx, input);
  caller.currentDeploymentId = scope.callerDeploymentId = id(22);
  caller.generation = scope.callerGeneration = '1';
  scope.callerRevision = JSON.stringify([1, id(2), id(12), '1', '1', id(22)]);
  assert.deepEqual(await resolveApiGrantInTransaction(tx, input), scope);
  await assert.rejects(resolveApiGrantInTransaction(tx, input, previous), { statusCode: 409 });
});

test('one explicit environment on both ends is a single admin scope', async () => {
  const request = { ...input, callerAppId: id(1), callerAppEnvironmentId: id(11) };
  const { tx, caller, scope } = fixture(request);
  caller.effectiveRole = 'admin';
  caller.protected = false;
  assert.deepEqual(await resolveApiGrantInTransaction(tx, request), scope);
});

test('legacy inputs cannot omit either application environment', async () => {
  const { tx } = fixture();
  for (const key of ['callerAppEnvironmentId', 'targetAppEnvironmentId']) {
    await assert.rejects(resolveApiGrantInTransaction(tx, { ...input, [key]: undefined }), { statusCode: 422 });
  }
});

function preparation() {
  const { tx, scope, target } = fixture();
  const placement = {
    caller: { appId: id(2), appEnvironmentId: id(12), gatewayEnvironmentIds: [id(6), id(5)] },
    target: { appId: id(1), appEnvironmentId: id(11), gatewayEnvironmentIds: [id(5)] },
  };
  const endpoints = [id(8), id(2), id(12), id(1), id(11), id(3), 'GET', '/internal/api/v1/orders'];
  const bootstrap = { ...scope };
  const result = { edge_id: id(30) };
  const steps: string[] = [];
  const connection = {
    ...tx,
    async query(sql: string, values: unknown[]) {
      if (sql.includes('app_api_bootstrap_environment_edge')) {
        steps.push('bootstrap');
        assert.deepEqual(values, [...endpoints, [id(6), id(5)], [id(5)]]);
        return { rows: [{ scope: bootstrap }] };
      }
      if (sql.includes('app_api_prepare_environment_edge')) {
        steps.push('prepare');
        assert.deepEqual([...values.slice(0, 8), JSON.parse(String(values[8])), values[9]], [...endpoints, scope, id(30)]);
        return { rows: [result] };
      }
      if (sql.includes('app_api_resolve_environment_edge')) steps.push('resolve');
      return tx.query(sql, values);
    },
  };
  return { connection, placement, scope, target, bootstrap, result, steps };
}

test('service prepares only after bootstrap and locked recheck using full trusted placement', async () => {
  const { connection, placement, scope, steps } = preparation();
  const spoofed = { ...input, gatewayEnvironmentId: id(6), placement: {}, callerGateways: [id(6)] };
  assert.equal(await prepareApiGrantInTransaction(connection, spoofed, placement, id(30), scope), id(30));
  assert.deepEqual(steps, ['bootstrap', 'resolve', 'prepare']);
});

test('rejects placement scoped to a sibling before any initialization', async () => {
  const { connection, placement, steps } = preparation();
  placement.caller.appEnvironmentId = id(99);
  await assert.rejects(prepareApiGrantInTransaction(connection, input, placement, id(30)), { statusCode: 409 });
  assert.deepEqual(steps, []);
});

test('stale confirmation, changed bootstrap and lost admin never reach prepare', async () => {
  for (const reason of ['confirmation', 'bootstrap', 'admin']) {
    const { connection, placement, scope, steps, bootstrap, target } = preparation();
    if (reason === 'bootstrap') bootstrap.bindingVersion++;
    if (reason === 'admin') target.effectiveRole = 'none';
    const expected = reason === 'confirmation' ? { ...scope, routeId: id(90) } : undefined;
    await assert.rejects(prepareApiGrantInTransaction(connection, input, placement, id(30), expected),
      { statusCode: reason === 'admin' ? 403 : 409 });
    assert.ok(!steps.includes('prepare'));
  }
});

test('propagates SQL errors and mismatched returned IDs so the transaction owner rolls back', async () => {
  const { connection, placement, result } = preparation();
  result.edge_id = id(90);
  await assert.rejects(prepareApiGrantInTransaction(connection, input, placement, id(30)), { statusCode: 409 });
  const failure = new Error('edge_conflict');
  const failing = { ...connection, async query(sql: string, values: unknown[]) {
    if (sql.includes('app_api_prepare_environment_edge')) throw failure;
    return connection.query(sql, values);
  } };
  await assert.rejects(prepareApiGrantInTransaction(failing, input, placement, id(30)), failure);
});

test('delayed preparation must recheck the published document version', async () => {
  const { tx, scope } = fixture();
  const previous = await resolveApiGrantInTransaction(tx, input);
  scope.documentVersion++;
  scope.documentId = id(9);
  await assert.rejects(resolveApiGrantInTransaction(tx, input, previous), { statusCode: 409 });
});
