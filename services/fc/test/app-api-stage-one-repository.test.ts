import { SignJWT } from 'jose';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseBusinessRepository } from '../src/lib/supabase-repo.js';
const uid = '00000000-0000-4000-8000-000000000001';
const app = '00000000-0000-4000-8000-000000000002';
const route = '00000000-0000-4000-8000-000000000003';
const env = '00000000-0000-4000-8000-000000000004';
const input = { method: 'GET' as const, path: '/internal/api/v1/items', callerAppIds: [app], enabled: true };
const view = { id: route, targetAppId: app, ...input, version: 1, desiredGeneration: 1, appliedGeneration: null, state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
function fixture(auth: any = { data: { user: { id: uid } } }, error: any = null, throws = false) {
  const calls: any[] = [];
  const repository = createSupabaseBusinessRepository({ supabaseUrl: 'https://db.example', publishableKey: 'public', accessToken: 'untrusted.jwt.token', trustedExternalJwtSecret: '',
    createClient: () => ({ auth: { getUser: async () => { calls.push('verified-user'); if (auth instanceof Error) throw auth; return auth; } } }),
    createServiceRoleClient: async () => { calls.push('service-client'); return { rpc: async (name: string, args: any) => { calls.push({ name, args }); if (throws) throw error; return { data: name.endsWith('list_routes') ? [view] : view, error }; } }; },
  });
  return { repository, calls };
}
test('repository uses verified user before service-only RPC, exact Task2 argument names', async () => {
  const { repository, calls } = fixture();
  assert.deepEqual(await repository.putStageOneRoute(app, route, input, 0, 'request-1', env), view);
  assert.deepEqual(calls, ['verified-user', 'service-client', { name: 'app_api_stage_one_put_route', args: { p_caller_user_id: uid, p_environment_id: env, p_target_app_id: app, p_route_id: route, p_expected_version: 0, p_input: input, p_idempotency_key: 'request-1' } }]);
});
test('list calls only service RPC with verified identity and trusted env', async () => {
  const { repository, calls } = fixture();
  assert.deepEqual(await repository.listStageOneRoutes(app, env), [view]);
  assert.deepEqual(calls, ['verified-user', 'service-client', { name: 'app_api_stage_one_list_routes', args: { p_caller_user_id: uid, p_target_app_id: app, p_environment_id: env } }]);
});
test('scoped route mutation passes the trusted App allowlist to the transaction', async () => {
  const { repository, calls } = fixture();
  await repository.putStageOneRoute(app, route, input, 0, 'scoped-request', env, [app]);
  assert.deepEqual(calls[2].args.p_app_allowlist, [app]);
});
for (const auth of [{ error: { message: 'raw-secret' } }, { data: { user: null } }, new Error('raw-secret')]) test('unverified user denied before constructing service client', async () => {
  const { repository, calls } = fixture(auth);
  await assert.rejects(() => repository.putStageOneRoute(app, route, input, 0, 'request', env), (e: any) => e.statusCode === 401 && !e.message.includes('raw-secret'));
  assert.deepEqual(calls, ['verified-user']);
});
for (const [code, status] of [['PT403', 403], ['PT404', 404], ['PT409', 409], ['PT422', 422], ['XX000', 503]]) test(`RPC ${code} maps ${status} without sensitive details`, async () => {
  for (const throws of [false, true]) {
    const { repository } = fixture(undefined, { code, message: 'raw-secret', details: 'password' }, throws);
    await assert.rejects(() => repository.putStageOneRoute(app, route, input, 0, 'request', env), (e: any) => e.statusCode === status && !e.message.includes('raw-secret') && e.details === undefined);
    await assert.rejects(() => repository.listStageOneRoutes(app, env), (e: any) => e.statusCode === status && !e.message.includes('raw-secret'));
  }
});

test('trusted external verified JWT subject is passed to service RPC; forged signature denied', async () => {
  const secret = 'trusted-stage-one-test-secret-of-sufficient-length';
  for (const valid of [true, false]) {
    let privileged = 0;
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(uid).setAudience('authenticated').setExpirationTime('1m').sign(new TextEncoder().encode(valid ? secret : 'forged-signature'));
    const repo = createSupabaseBusinessRepository({ supabaseUrl: 'https://db.example', publishableKey: 'public', accessToken: token, trustedExternalJwtSecret: secret,
      createClient: () => ({ auth: { getUser: () => { throw Error('GoTrue must not be used for external JWT'); } } }),
      createServiceRoleClient: () => { privileged++; return { rpc: async (_name: string, args: any) => { assert.equal(args.p_caller_user_id, uid); return { data: [view], error: null }; } }; },
    });
    if (valid) assert.deepEqual(await repo.listStageOneRoutes(app, env), [view]);
    else await assert.rejects(() => repo.listStageOneRoutes(app, env), (e: any) => e.statusCode === 401);
    assert.equal(privileged, valid ? 1 : 0);
  }
});
