import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareScopedGrantInTransaction, readScopedBinding, readScopedOrigin, resolveScopedPlacement } from '../../src/lib/app-api/scoped-bindings.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const input = {
  callerAppId: id(1), callerAppEnvironmentId: id(11), targetAppId: id(2), targetAppEnvironmentId: id(22),
  operationId: id(3), method: 'GET', path: '/internal/api/v1/items',
};
const placement = {
  caller: { appId: id(1), appEnvironmentId: id(11), gatewayEnvironmentIds: [id(5), id(6)] },
  target: { appId: id(2), appEnvironmentId: id(22), gatewayEnvironmentIds: [id(6)] },
};
const tx = (row: Record<string, unknown>) => ({
  actorId: id(4), teamId: id(7), async query() { return { rows: [row] }; },
});

test('both complete eligibility sets come from platform placement even before deployment', async () => {
  await assert.rejects(resolveScopedPlacement(tx({placement}),{...input,path:"/internal/api/v1/teamclu-readiness"}));
  const request = { ...input, gatewayEnvironmentIds: [id(99)] };
  assert.deepEqual(await resolveScopedPlacement(tx({ placement }), request), placement);
  for (const patch of [{ appEnvironmentId: id(12) }, { appId: id(9) }, { gatewayEnvironmentIds: [id(8)] },
    { gatewayEnvironmentIds: [id(5), id(6)] }, { gatewayEnvironmentIds: [id(6), id(6)] }]) {
    const bad = { ...placement, target: { ...placement.target, ...patch } };
    await assert.rejects(resolveScopedPlacement(tx({ placement: bad }), request));
  }
  await assert.rejects(resolveScopedPlacement(tx({ placement }), { ...input, path: input.path + '/..' }));
});

test('binding is pinned to caller, team, environment, gateway and exact revision', async () => {
  const binding = { gatewayEnvironmentId: id(6), appId: id(1), appEnvironmentId: id(11),
    teamId: id(7), role: 'caller', reservationId: id(9), revision: 1, secretId: id(10) };
  const read = (value: unknown) => readScopedBinding(tx({ binding: value }), id(6), id(1), id(11), 'caller');
  assert.deepEqual(await read(binding), binding);
  await assert.rejects(read(null));
  for (const patch of [{ role: 'provider' }, { appEnvironmentId: id(12) }, { gatewayEnvironmentId: id(5) },
    { teamId: id(8) }, { secretId: null }, { revision: 1.2 }, { reservationId: 'legacy' }]) {
    await assert.rejects(read({ ...binding, ...patch }));
  }
});

test('provider origin requires a mapped Host and canonical private FC address', async () => {
  const origin = { gatewayHost: 'e-00000000000040008000000000000009.gateway.test',
    upstreamOrigin: 'https://prod.cn-hangzhou-vpc.fcapp.run', attemptId: id(8) };
  const read = (value: unknown) => readScopedOrigin(tx({ origin: value }), id(6), id(2), id(22));
  assert.deepEqual(await read(origin), origin);
  await assert.rejects(read(null));
  for (const patch of [{ attemptId: null }, { gatewayHost: 'arbitrary.test' },
    { upstreamOrigin: 'https://prod.cn-hangzhou.fcapp.run' }, { upstreamOrigin: origin.upstreamOrigin + '/' }]) {
    await assert.rejects(read({ ...origin, ...patch }));
  }
});

test('provider metadata cannot be substituted with caller credentials', async () => {
  const binding = { gatewayEnvironmentId: id(6), appId: id(2), appEnvironmentId: id(22),
    teamId: id(7), role: 'provider', reservationId: id(9), revision: 1, keyId: id(8), thumbprint: 'a'.repeat(43) };
  const read = (value: unknown) => readScopedBinding(tx({ binding: value }), id(6), id(2), id(22), 'provider');
  assert.deepEqual(await read(binding), binding);
  for (const patch of [{ secretId: id(12) }, { thumbprint: null }, { keyId: null }]) {
    await assert.rejects(read({ ...binding, ...patch }));
  }
});

test('grant preparation passes both entire trusted sets and pins the request before the first await', async () => {
  const request = { ...input, caller: placement.target, gatewayEnvironmentIds: [id(99)] };
  const stopped = new Error('stop at bootstrap');
  const session = {
    actorId: id(4), teamId: id(7),
    async query(sql: string, values: unknown[]) {
      if (sql.includes('app_api_scoped_placement')) {
        assert.deepEqual(values, [id(4), id(1), id(11), id(2), id(22), id(3), 'GET', '/internal/api/v1/items']);
        request.targetAppEnvironmentId = id(88);
        return { rows: [{ placement }] };
      }
      assert.match(sql, /app_api_bootstrap_environment_edge/);
      assert.deepEqual(values, [id(4), id(1), id(11), id(2), id(22), id(3), 'GET', '/internal/api/v1/items',
        [id(5), id(6)], [id(6)]]);
      throw stopped;
    },
  };
  await assert.rejects(prepareScopedGrantInTransaction(session, request, id(10)), error => error === stopped);
});
