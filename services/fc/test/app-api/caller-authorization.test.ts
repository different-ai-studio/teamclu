import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeStageOneManagementRepo } from '../../src/lib/supabase-repo/app-api-stage-one.js';
import { makeCatalogAccessRepo } from '../../src/lib/supabase-repo/app-api-requests.js';
import { encryptionKey, id } from './catalog-access-fixture.js';

test('V2 enrollment, routes, grants and approval decisions preserve SQL denial regardless of caller binding', async t => {
  encryptionKey(t);
  const appId = id(1), callerAppId = id(2), environmentId = id(3);
  for (const code of ['PT403', 'PT404']) {
    const responses = [];
    for (const bound of [false, true]) {
      const calls = [];
      const deps = {
        getCurrentUser: async () => ({ data: { user: { id: id(4) } } }),
        serviceRoleClient: async () => ({
          from(table: string) {
            if (table === 'app_secret_mode') return {
              select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { enabled: true } }) }) }),
            };
            assert.equal(table, 'app_environment_migrations');
            return { select: () => ({ in: async () => ({
              data: bound ? [{ app_id: callerAppId, initial_environment_id: id(8) }] : [],
            }) }) };
          },
          async rpc(name, args) {
            calls.push(name);
            const manual = name === 'app_api_enroll_role';
            const candidate = manual ? args.p_ciphertext : args.p_ciphertexts[callerAppId];
            if (bound) assert.ok(candidate.startsWith('v2:'));
            else assert.equal(candidate, manual ? null : undefined);
            return { error: { code } };
          },
        }),
      };
      const manager = makeStageOneManagementRepo(deps);
      const catalog = makeCatalogAccessRepo(deps);
      const input = { callerAppId, gatewayEnvironmentId: environmentId, approvedOperationIds: [id(6)] };
      const results = [];
      for (const invoke of [
        () => manager.enrollAppRole({ appId: callerAppId, role: 'caller', environmentId, scope: [id(5)], idempotencyKey: 'enroll' }),
        () => manager.putStageOneRoute(appId, id(7), {
          method: 'GET', path: '/internal/api/v1/items', enabled: true, callerAppIds: [callerAppId],
        }, 0, 'route', environmentId, undefined, 'default'),
        () => catalog.catalogAccess('grant', appId, input),
        () => catalog.catalogAccess('decision', appId, input),
      ]) {
        await assert.rejects(invoke, (e: any) => {
          results.push([e.statusCode, e.message]);
          return e.statusCode === Number(code.slice(2));
        });
      }
      assert.deepEqual(calls, ['app_api_enroll_role', 'app_api_default_put_route', 'app_api_operation', 'app_api_requests']);
      responses.push(results);
    }
    assert.deepEqual(responses[0], responses[1]);
  }
});
