import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQaAcceptanceManagement } from '../../src/lib/app-api/qa-acceptance-management.js';

const A = '2599f935-4f70-4090-9a2a-71fa42362699';
const B = '3bfbd199-a447-4f56-888a-b5b838211225';
const environmentId = '00000000-0000-4000-8000-000000000901';
const routeId = '00000000-0000-4000-8000-000000000902';
const managerUserId = '00000000-0000-4000-8000-000000000903';
const memberUserId = '00000000-0000-4000-8000-000000000904';
const path = '/internal/api/v1/stage-one-qa';
const start = 1798260000000;
const cutoff = new Date(start + 60_000).toISOString();

test('normal route enforces the isolated manager, sole target and the two allowed edits', async () => {
  let now = start;
  let observed = 0;
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://api.dev.teamclu.cn/v1/auth/identities');
    assert.equal(options?.redirect, 'error');
    const bearer = new Headers(options?.headers).get('authorization');
    return Response.json({ items: [
      { userId: managerUserId, isCurrent: bearer === 'Bearer qa-manager' },
      { userId: memberUserId, isCurrent: bearer !== 'Bearer qa-manager' },
    ] });
  };
  const app = createQaAcceptanceManagement({
    environmentId, routeId, managerUserId, memberUserId, cutoff, fetcher, now: () => now,
    createRpc: () => async (operation, params) => {
      observed++;
      assert.equal(operation, 'app_api_stage_one_put_route');
      assert.equal(params.p_environment_id, environmentId);
      assert.equal(params.p_caller_user_id, managerUserId);
      assert.deepEqual(params.p_app_allowlist, [A, B]);
      return { id: routeId, targetAppId: B, ...(params.p_input as object),
        version: 1 + Number(params.p_expected_version), desiredGeneration: 7 + Number(params.p_expected_version),
        appliedGeneration: null, state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
    },
  });
  function put({
    bearer = 'qa-manager', route = routeId, target = B, method = 'GET', expectedVersion = 0, enabled = true,
  } = {}) {
    return app.request('/v1/apps/' + target + '/internal-api/routes/' + route, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', 'Idempotency-Key': 'case-' + expectedVersion },
      body: JSON.stringify({ environmentId, expectedVersion, method, path, enabled, callerAppIds: enabled ? [A] : [] }),
    });
  }
  // The verified session for a linked member is not the manager's current identity.
  assert.equal((await put({ bearer: 'qa-member' })).status, 403);
  assert.equal((await put({ target: A })).status, 403);
  assert.equal((await put({ method: 'POST' })).status, 403);
  assert.equal((await put({ route: memberUserId })).status, 403);
  assert.equal(observed, 0);

  const grant = await put();
  assert.equal(grant.status, 200);
  assert.equal((await grant.json() as { desiredGeneration: number }).desiredGeneration, 7);
  const revoke = await put({ expectedVersion: 1, enabled: false });
  assert.equal(revoke.status, 200);
  assert.equal((await revoke.json() as { desiredGeneration: number }).desiredGeneration, 8);
  now += 60_000;
  assert.equal((await put()).status, 401);
  assert.equal(observed, 2);
});

test('isolated management cannot be bound to the shared dev publisher environment', () => {
  assert.throws(() => createQaAcceptanceManagement({
    environmentId: '0f2f0e5b-119d-4507-bc38-d73374e95f30', routeId, managerUserId, memberUserId, cutoff, now: () => start,
    createRpc: () => { throw Error('must not connect'); },
  }), /Invalid isolated QA management scope/);
});
