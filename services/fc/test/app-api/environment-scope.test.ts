import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveApiEdge } from '../../src/lib/app-api/environment-scope.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const input = {
  callerAppId: id(1), callerAppEnvironmentId: id(11),
  targetAppId: id(2), targetAppEnvironmentId: id(22),
  operationId: id(3), method: 'GET', path: '/internal/api/v1/orders',
};

function fixture() {
  const operation = {
    operationId: id(3), method: 'GET', path: '/internal/api/v1/orders',
    gatewayEnvironmentId: id(5), active: true,
  };
  const caller = {
    appId: id(1), appEnvironmentId: id(11), teamId: id(4), name: 'Test', isDefault: true,
    active: true, deleted: false, frozen: false, protected: false, environmentAdmin: false,
    gatewayEnvironmentIds: [id(5), id(6)], revision: 'A:rev/1', operations: [],
  };
  const target = {
    ...caller, appId: id(2), appEnvironmentId: id(22), name: 'Prod',
    environmentAdmin: true, gatewayEnvironmentIds: [id(5)], revision: 'B:rev/2', operations: [operation],
  };
  const sibling = { ...target, appEnvironmentId: id(21), name: 'Test', isDefault: false, operations: [] };
  const inventory = { userId: id(8), teamId: id(4), environments: [caller, target, sibling] };
  return { caller, target, sibling, operation, inventory };
}

test('explicit Test → Prod needs only target admin and keeps opaque revisions after rename and default switch', () => {
  const { inventory, target, sibling } = fixture();
  const expected = {
    ...input, teamId: id(4), gatewayEnvironmentId: id(5),
    callerRevision: 'A:rev/1', targetRevision: 'B:rev/2',
  };
  const spoofed = { ...input, gatewayEnvironmentId: id(6), upstream: 'https://invalid.example' };
  assert.deepEqual(resolveApiEdge(spoofed, inventory), expected);
  target.name = sibling.name;
  target.isDefault = false;
  sibling.isDefault = true;
  assert.deepEqual(resolveApiEdge(input, inventory), expected);
});

for (const key of ['callerAppEnvironmentId', 'targetAppEnvironmentId'] as const) {
  test(`legacy request missing ${key} cannot fall back even with one environment per app`, () => {
    const { inventory } = fixture();
    inventory.environments.pop();
    for (const value of [undefined, null, '']) {
      assert.throws(() => resolveApiEdge({ ...input, [key]: value }, inventory), { statusCode: 409 });
    }
  });
}

for (const side of ['caller', 'target'] as const) {
  test(`${side} wrong owner, missing and cross-team identities are indistinguishable`, () => {
    for (const patch of [{ appId: id(99) }, { appEnvironmentId: id(99) }, { teamId: id(99) }]) {
      const data = fixture();
      Object.assign(data[side], patch);
      assert.throws(() => resolveApiEdge(input, data.inventory), { statusCode: 404, code: 'app_api_not_found' });
    }
  });

  test(`${side} inactive, frozen, unversioned or ambiguous inventory blocks authorization`, () => {
    for (const patch of [{ active: false }, { frozen: true }, { revision: '' }, { frozen: undefined },      { deleted: true }, { revision: '   ' }]) {
      const data = fixture();
      Object.assign(data[side], patch);
      assert.throws(() => resolveApiEdge(input, data.inventory), { statusCode: 409 });
    }
    const data = fixture();
    data.inventory.environments.push(data[side]);
    assert.throws(() => resolveApiEdge(input, data.inventory), { statusCode: 409 });
  });
}

test('caller and sibling administrators cannot authorize on target', () => {
  const { caller, target, inventory } = fixture();
  caller.environmentAdmin = true;
  target.environmentAdmin = false;
  assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 403 });
});

test('protected target waits for C2, protected caller does not require co-approval', () => {
  const { caller, target, inventory } = fixture();
  caller.protected = true;
  assert.equal(resolveApiEdge(input, inventory).targetAppEnvironmentId, id(22));
  target.protected = true;
  assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 409 });
});

test('a unique common gateway is required before matching an operation', () => {
  const { target, inventory } = fixture();
  for (const gateways of [[id(7)], [id(5), id(6)]]) {
    target.gatewayEnvironmentIds = gateways;
    assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 409 });
  }
});

test('only the active operation in the selected target and gateway matches by ID, method and literal path', () => {
  const { inventory } = fixture();
  for (const patch of [
    { targetAppEnvironmentId: id(21) }, { operationId: id(9) }, { method: 'POST' }, { path: input.path + '/1' },
  ]) {
    assert.throws(() => resolveApiEdge({ ...input, ...patch }, inventory), { statusCode: 409 });
  }
  for (const patch of [{ active: false }, { gatewayEnvironmentId: id(6) }]) {
    const data = fixture();
    Object.assign(data.operation, patch);
    assert.throws(() => resolveApiEdge(input, data.inventory), { statusCode: 409 });
  }
});

test('even a matching inventory entry cannot authorize invalid internal routes', () => {
  for (const patch of [{ method: 'get' }, { path: '/orders' }, { path: input.path + '/../x' }, { path: input.path + '/*' }]) {
    const { operation, inventory } = fixture();
    Object.assign(operation, patch);
    assert.throws(() => resolveApiEdge({ ...input, ...patch }, inventory), { statusCode: 409 });
  }
});

test('missing protection policy cannot bypass C2', () => {
  const { target, inventory } = fixture();
  target.protected = undefined;
  assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 409 });
});

test('duplicate target operation bindings fail closed', () => {
  const { target, operation, inventory } = fixture();
  target.operations.push({ ...operation });
  assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 409 });
});

test('opaque revisions preserve surrounding whitespace but reject whitespace-only tokens', () => {
  const { caller, inventory } = fixture();
  caller.revision = ' token ';
  assert.equal(resolveApiEdge(input, inventory).callerRevision, ' token ');
  caller.revision = '  ';
  assert.throws(() => resolveApiEdge(input, inventory), { statusCode: 409 });
});

test('B1 v1 facts require independent readiness and target role before 4B resolution', async () => {
  const { apiEnvironmentFacts } = await import('../../src/lib/app-environments/api.js');
  const { caller, target, inventory } = fixture();
  for (const env of [caller, target]) {
    const snapshot = {
      ...env, lifecycle: 'active' as const, effectiveRole: env === caller ? 'none' as const : 'admin' as const,
      generation: '7', bindingRevision: '2', currentDeploymentId: id(10),
      revision: JSON.stringify([1, env.appId, env.appEnvironmentId, '2', '7', id(10)]),
    };
    assert.equal(apiEnvironmentFacts(snapshot, false).active, false);
    assert.equal(apiEnvironmentFacts({ ...snapshot, lifecycle: 'purging' }, true).deleted, true);
    assert.equal(apiEnvironmentFacts({ ...snapshot, currentDeploymentId: null }, true).active, false);
    Object.assign(env, apiEnvironmentFacts(snapshot, true));
  }
  assert.equal(resolveApiEdge(input, inventory).targetRevision, `[1,"${id(2)}","${id(22)}","2","7","${id(10)}"]`);
});
