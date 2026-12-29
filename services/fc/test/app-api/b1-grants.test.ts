import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { prepareB1Grant, revokeB1Grant, type GrantTx } from '../../src/lib/app-api/b1-grants.js';

const teamId = randomUUID(), gateway = randomUUID(), provider = randomUUID();
const edge = {
  callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(),
  targetAppId: randomUUID(), targetAppEnvironmentId: provider,
  operationId: randomUUID(), method: 'GET', path: '/internal/api/v1/items',
};
const previous = process.env.APP_SECRETS_ENCRYPTION_KEY;
test.before(() => { process.env.APP_SECRETS_ENCRYPTION_KEY = randomBytes(32).toString('base64'); });
test.after(() => {
  if (previous === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
  else process.env.APP_SECRETS_ENCRYPTION_KEY = previous;
});

// Only substitute the transaction transport. Real request conflicts and retention are tested in pgTAP.
function fixture(request = edge, gatewayEnvironmentId = gateway, bindingRevision = '9007199254740993') {
  function snapshot(appId: string, appEnvironmentId: string, effectiveRole: string) {
    return { appId, appEnvironmentId, effectiveRole, teamId, lifecycle: 'active', frozen: false,
      protected: false, generation: '0', bindingRevision, currentDeploymentId: null, gatewayEnvironmentIds: [],
      revision: JSON.stringify([1, appId, appEnvironmentId, bindingRevision, '0', null]) };
  }
  const caller = snapshot(request.callerAppId, request.callerAppEnvironmentId, 'none');
  const target = snapshot(request.targetAppId, request.targetAppEnvironmentId, 'admin');
  const scope = {
    ...request, teamId, gatewayEnvironmentId, documentId: randomUUID(), documentVersion: 1,
    routeId: randomUUID(), bindingVersion: 1, callerRevision: caller.revision, targetRevision: target.revision,
    callerGeneration: '0', targetGeneration: '0', callerBindingRevision: bindingRevision,
    targetBindingRevision: bindingRevision, callerDeploymentId: null, targetDeploymentId: null, gatewaysReady: false,
  };
  const writes: unknown[][] = [];
  let registered: string | null = null;
  const actorId = randomUUID();
  const tx: GrantTx = { actorId, teamId, async query(sql, values) {
    const row = (result: Record<string, unknown>) => ({ rows: [result] });
    switch (sql.match(/amux\.(\w+)/)?.[1]) {
      case 'app_api_scoped_placement':
        assert.equal(values[0], actorId);
        return row({ placement: { caller: { ...caller, gatewayEnvironmentIds: [gatewayEnvironmentId, randomUUID()] },
          target: { ...target, gatewayEnvironmentIds: [gatewayEnvironmentId] } } });
      case 'app_api_bootstrap_environment_edge':
      case 'app_api_resolve_environment_edge': return row({ scope });
      case 'lock_environment_snapshots': return { rows: [] };
      case 'read_environment_snapshot': return row({ snapshot: values[2] === caller.appEnvironmentId ? caller : target });
      case 'app_api_prepare_environment_edge':
        assert.equal(values[0], actorId);
        return row({ edge_id: values[9] });
      case 'app_api_issue_environment_caller':
        writes.push(values.slice(0, 5));
        return row({ reservation_id: randomUUID() });
      case 'app_api_scoped_binding':
        assert.deepEqual(values, [gatewayEnvironmentId, target.appId, target.appEnvironmentId, 'provider']);
        return row({ binding: registered && { reservationId: registered, keyId: 'v2-' + provider,
          gatewayEnvironmentId, teamId, appId: target.appId, appEnvironmentId: target.appEnvironmentId,
          role: 'provider', revision: 1, thumbprint: 'a'.repeat(43) } });
      case 'app_api_reserve_scoped_key':
        writes.push(values);
        return row({ job: { jobId: randomUUID(), gatewayEnvironmentId, teamId, appId: target.appId,
          appEnvironmentId: target.appEnvironmentId, reservationId: values[4], revision: 1, role: 'provider',
          generation: '0', keyId: 'v2-' + provider } });
      default: throw Error('unexpected RPC');
    }
  } };
  return { tx, caller, target, scope, writes, register(id: string) { registered = id; } };
}

test('first grant and retry pin the same A2 request and one provider reservation before deployment', async () => {
  const { tx, writes } = fixture();
  const id = randomUUID();
  assert.equal(await prepareB1Grant(tx, edge, id), id);
  assert.equal(await prepareB1Grant(tx, edge, id), id);
  assert.equal(writes.length, 4);
  const reservation = writes[1][4];
  assert.match(String(reservation), /^[0-9a-f-]{36}$/);
  const pair = [[gateway, edge.callerAppId, edge.callerAppEnvironmentId, '0', id],
    [gateway, teamId, edge.targetAppId, provider, reservation, 1, '0', '9007199254740993']];
  assert.deepEqual(writes, [...pair, ...pair]);
});

test('pending key is shared across callers but isolated by gateway, environment and exact revision', async () => {
  async function reserve(request = edge, gw = gateway, revision?: string) {
    const { tx, writes } = fixture(request, gw, revision);
    await prepareB1Grant(tx, request, randomUUID());
    return writes[1][4];
  }
  const [first, second] = await Promise.all([reserve(), reserve({ ...edge, callerAppEnvironmentId: randomUUID() })]);
  assert.equal(first, second);
  assert.notEqual(first, await reserve(edge, randomUUID()));
  assert.notEqual(first, await reserve({ ...edge, targetAppEnvironmentId: randomUUID() }));
  assert.notEqual(first, await reserve(edge, gateway, '9007199254740992'));
});

test('existing provider keeps its own reservation after registration', async () => {
  const { tx, writes, register } = fixture();
  const existing = randomUUID();
  register(existing);
  await prepareB1Grant(tx, edge, randomUUID());
  assert.equal(writes[1][4], existing);
});

test('a retry cannot reuse a provider from another scope or an incomplete binding', async () => {
  const { tx, register, writes } = fixture();
  const id = randomUUID();
  register(randomUUID());
  await prepareB1Grant(tx, edge, id);
  for (const patch of [{ appEnvironmentId: randomUUID() }, { teamId: randomUUID() },
    { appId: randomUUID() }, { gatewayEnvironmentId: randomUUID() }, { role: 'caller' },
    { keyId: undefined }, { revision: 2 }]) {
    const retry: GrantTx = { ...tx, async query(sql, values) {
      const result = await tx.query(sql, values);
      if (sql.includes('app_api_scoped_binding')) Object.assign(result.rows[0].binding as object, patch);
      return result;
    } };
    writes.length = 0;
    await assert.rejects(prepareB1Grant(retry, edge, id), { statusCode: 409 });
    assert.equal(writes.length, 0);
  }
});

test('caller admin, demotion, protection, and stale confirmation cannot provision either side', async () => {
  const { tx, caller, target, scope, writes } = fixture();
  caller.effectiveRole = 'admin';
  target.effectiveRole = 'write';
  await assert.rejects(prepareB1Grant(tx, edge, randomUUID()), { statusCode: 403 });
  await assert.rejects(prepareB1Grant(tx, edge, randomUUID(), scope), { statusCode: 403 });
  target.effectiveRole = 'admin';
  target.protected = true;
  await assert.rejects(prepareB1Grant(tx, edge, randomUUID(), scope), { statusCode: 409 });
  target.protected = false;
  await assert.rejects(prepareB1Grant(tx, edge, randomUUID(), { ...scope, targetGeneration: '1' }), { statusCode: 409 });
  assert.deepEqual(writes, []);
});

test('revoke forwards only the authenticated actor and explicit edge and rejects ambiguous replies', async () => {
  const actorId = randomUUID(), id = randomUUID();
  const rows = [{ revoked: true }];
  const tx: GrantTx = { actorId, teamId, async query(sql, values) {
    assert.match(sql, /amux\.app_api_revoke_environment_edge/);
    assert.deepEqual(values, [actorId, id, teamId]);
    return { rows };
  } };
  assert.equal(await revokeB1Grant(tx, id), true);
  rows.splice(0);
  await assert.rejects(revokeB1Grant(tx, id));
  rows.push({ revoked: true }, { revoked: true });
  await assert.rejects(revokeB1Grant(tx, id));
});

test('same request cannot silently switch targets on delayed confirmation', async () => {
  const first = fixture();
  const id = randomUUID();
  await prepareB1Grant(first.tx, edge, id, first.scope);
  const changed = { ...edge, targetAppEnvironmentId: randomUUID() };
  const next = fixture(changed);
  await assert.rejects(prepareB1Grant(next.tx, changed, id, first.scope), { statusCode: 409 });
  assert.deepEqual(next.writes, []);
});

test('foreign pending reservation propagates PT409 until the original writer registers its key', async () => {
  const { tx, register, writes } = fixture();
  const id = randomUUID(), foreign = randomUUID();
  const attempt = (): GrantTx => ({ ...tx, async query(sql, values) {
    if (sql.includes('app_api_reserve_scoped_key') && values[4] !== foreign) {
      throw Object.assign(Error('key_reservation_conflict'), { code: 'PT409' });
    }
    return tx.query(sql, values);
  } });
  await assert.rejects(prepareB1Grant(attempt(), edge, id), { code: 'PT409' });
  register(foreign);
  assert.equal(await prepareB1Grant(attempt(), edge, id), id);
  assert.equal(writes.at(-1)?.[4], foreign);
});
