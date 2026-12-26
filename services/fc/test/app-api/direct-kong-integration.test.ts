import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../../src/app.js';
import { createDirectController } from '../../src/lib/app-api/direct-kong-controller.js';
import { makeStageOneManagementRepo } from '../../src/lib/supabase-repo/app-api-stage-one.js';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { seal } from '../../src/lib/provisioning/app-secrets.js';

const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
const environment = uuid(901);
const caller = uuid(11);
const target = uuid(12);
const otherCaller = uuid(13);
const route = uuid(301);
const origin = 'https://stage-one-origin.test';
const gatewayHost = 'direct-target.test';

test('Cloud API grants, selectively revokes and withdraws a route with durable direct Kong receipts', async () => {
  const path = '/internal/api/v1/items';
  const db = new PGlite();
  const apps = [caller, otherCaller, target];
  const env = {
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_STAGE_ONE_APP_ALLOWLIST: apps.join(','),
    APP_API_GATEWAY_ENVIRONMENT_ID: environment,
    APP_API_DIRECT_KONG_INVENTORY: JSON.stringify({ [target]: { gatewayHost, upstreamOrigin: origin } }),
    APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };

  async function rpc(name: string, args: Record<string, unknown>) {
    if (!/^app_api_stage_one_[a-z_]+$/.test(name)) throw Error('unexpected fixture RPC');
    const entries = Object.entries(args);
    const call = `amux.${name}(${entries.map(([key], i) => `${key} => $${i + 1}`).join(',')})`;
    const sql = name.endsWith('_claim') ? `select * from ${call}` : `select ${call} as value`;
    const { rows } = await db.query<Record<string, unknown>>(sql, entries.map(([key, value]) => key === 'p_routes' ? JSON.stringify(value) : value));
    return name.endsWith('_claim') ? rows : rows[0].value;
  }
  try {
    for (const file of ['current-schema.sql', 'authorization-schema.sql']) {
      await db.exec(await readFile(new URL(`../fixtures/app-api-stage-one/${file}`, import.meta.url), 'utf8'));
    }
    for (const file of [
      '20261005000000_app_undeploy_lifecycle',
      '20261125200000_app_platform_p2_expand',
      '20261223080000_app_api_stage_one_foundations',
      '20261223090000_app_api_stage_one',
      '20261223091000_app_api_stage_one_fencing',
    ]) {
      await db.exec(await readFile(new URL(`../../../supabase/migrations/${file}.sql`, import.meta.url), 'utf8'));
    }
    await db.exec(await readFile(new URL('../fixtures/app-api-stage-one/kong/receipt-schema.sql', import.meta.url), 'utf8'));
    await db.exec(await readFile(new URL('../../../supabase/migrations/20261223100000_app_api_stage_one_deploy_receipts.sql', import.meta.url), 'utf8'));
    for (const file of ['20261226160000_app_api_direct_kong', '20261226170000_app_api_publication_status']) {
      await db.exec(await readFile(new URL(`../../../supabase/migrations/${file}.sql`, import.meta.url), 'utf8'));
    }
    await db.query("insert into amux.app_api_environments(id,name) values ($1,'kong-integration')", [environment]);
    await db.query('update amux.apps set fc_endpoint=$1 where id=$2', [origin, target]);
    await db.query(`insert into amux.apps
      (id,team_id,org_id,app_code,fc_status,fc_endpoint,deployed_revision,created_by_user_id,created_by_actor_id)
      values ($1,$2,$2,'a-0123456789af','live','https://fixture.invalid','deploy-1',$3,$4)`,
    [otherCaller, uuid(1), uuid(201), uuid(401)]);
    const digest = (value: string) => createHash('sha256').update(value);
    async function finalizeFixtureDeploy(appId: string, callerEvidence: object | null, keyEvidence: object | null) {
      const attempt = randomUUID();
      const token = randomUUID();
      const revision = digest(appId).digest('hex').slice(0, 40);
      const functionName = 'local-fixture-' + appId;
      await db.query(`update amux.apps set fc_status='awaiting_build',fc_function_name=$2,
        deploy_attempt_id=$3,deploy_token=$4 where id=$1`, [appId, functionName, attempt, token]);
      const { rows: [{ id: operation }] } = await db.query<{ id: string }>(
        "select amux.begin_app_lifecycle($1,'deploy',$2)->>'id' as id", [appId, token],
      );
      await db.query("update amux.apps set fc_status='deploying' where id=$1", [appId]);
      await db.query(`update amux.app_lifecycle_operations set in_flight=true,
        snapshot=snapshot||jsonb_build_object('archiveAttemptId',$2::text) where id=$1`, [operation, attempt]);
      // The production finalizer validates and persists an explicitly local mock provider observation.
      const evidence = {
        functionId: functionName,
        deployMarker: digest(attempt).digest('hex').slice(0, 32),
        artifactKind: 'fc-zip-checksum',
        artifactIdentity: '1234567890',
      };
      await db.query('select amux.app_api_stage_one_finalize_deploy($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [
        environment, appId, uuid(201), operation, token, functionName, attempt, revision, callerEvidence, keyEvidence, evidence,
        {
          fc_endpoint: appId === target ? origin : 'https://fixture.invalid', runtime: 'node', uses_app_code_domain: false,
          start_spec: {}, env_deployed_at: new Date().toISOString(), deployed_revision: revision,
          git_commit_sha: revision, deployed_auth_mode: 'none', deployed_type: 'static_web',
        },
      ]);
      return { attempt, revision };
    }
    async function seedCaller(appId: string) {
      const secret = randomBytes(32).toString('base64url');
      const ciphertext = seal(callerCredentialKind(environment, appId), secret, env);
      const credential = await db.query<{ id: string }>(
        'select id from amux.app_api_ensure_caller($1,$2,$3,$4)',
        [environment, appId, `integration-caller-${appId}`, ciphertext],
      );
      const { attempt, revision } = await finalizeFixtureDeploy(appId, {
        id: credential.rows[0].id, revision: 1, ciphertextHash: digest(ciphertext).digest('hex'),
      }, null);
      assert.deepEqual((await db.query(`select deployed_revision,deployed_app_revision,deployed_attempt_id
        from amux.app_api_callers where id=$1`, [credential.rows[0].id])).rows,
      [{ deployed_revision: 1, deployed_app_revision: revision, deployed_attempt_id: attempt }]);
    }
    await seedCaller(caller);
    await seedCaller(otherCaller);
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keyId = target + '-v1';
    await db.query(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem)
      values ($1,$2,$3,$4,$5)`, [environment, uuid(1), target, keyId, pem]);
    const { e, kty, n } = createPublicKey(pem).export({ format: 'jwk' });
    const thumbprint = digest(JSON.stringify({ e, kty, n })).digest('base64url');
    const { attempt, revision } = await finalizeFixtureDeploy(target, null, { keyId, revision: 1, pemHash: digest(pem).digest('hex'), thumbprint });
    assert.deepEqual((await db.query(`select signing_key_id,public_key_thumbprint
      from amux.app_api_stage_one_deploy_receipts where attempt_id=$1`, [attempt])).rows,
    [{ signing_key_id: keyId, public_key_thumbprint: thumbprint }]);
    // Simulate the protected key readiness marker for this fixture deployment.
    await db.query(`update amux.app_api_signing_keys set deployed_revision=1,deployed_app_revision=$3
      where environment_id=$1 and app_id=$2`, [environment, target, revision]);
    const app = createApp({
      stageOneManagement: { environmentId: environment, appAllowlist: new Set(apps) },
      createRepository: ({ accessToken }) => makeStageOneManagementRepo({
        getCurrentUser: async () => ({ data: { user: accessToken === 'fixture-admin' ? { id: uuid(201) } :
          accessToken === 'fixture-member' ? { id: uuid(202) } : null } }),
        serviceRoleClient: async () => ({
          rpc: async (name: string, args: Record<string, unknown>) => {
            try { return { data: await rpc(name, args) }; }
            catch (error) { return { error }; }
          },
        }),
      }),
      createAuthRepository: () => ({}),
    });
    async function put(version: number, callerAppIds: string[], actor = 'fixture-admin', status = 200) {
      const res = await app.request(`/v1/apps/${target}/internal-api/routes/${route}`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + actor,
          'Content-Type': 'application/json',
          'Idempotency-Key': `fixture-route-${version}`,
        },
        body: JSON.stringify({
          environmentId: environment, expectedVersion: version,
          method: 'GET', path, callerAppIds, enabled: callerAppIds.length > 0,
        }),
      });
      assert.equal(res.status, status);
      return await res.json() as { desiredGeneration: number; version: number };
    }
    const before = await db.query('select generation from amux.app_api_environments where id=$1', [environment]);
    await put(0, [caller], 'fixture-member', 403);
    assert.deepEqual((await db.query('select generation from amux.app_api_environments where id=$1', [environment])).rows, before.rows);

    // Exercise the real SQL lease, mutation fence and ACK with an in-memory Kong route table.
    const routes = new Set<string>();
    const checkedKeys: string[][] = [];
    const controller = createDirectController(env, {
      rpc,
      async checkKeys(keys) { checkedKeys.push(keys.map(key => key.publicKeyPem)); },
      admin: hooks => ({
        environmentId: environment,
        async listManaged() { return [...routes]; },
        async withdrawRoute(name) {
          await hooks.beforeMutation();
          routes.delete(name);
          await hooks.afterMutation();
        },
        async putRoute(spec) {
          await hooks.beforeMutation();
          routes.add(spec.name);
          await hooks.afterMutation();
        },
        async readRoute(spec) { return routes.has(spec.name); },
        async putService() {}, async replaceServicePlugins() {}, async putConsumer() {},
        async replaceCallerCredential() {}, async replaceCallerGroups() {},
        async readCaller() { return true; }, async readService() { return true; },
      }),
    })!;
    async function apply(generation: number, expectedCallers: string[]) {
      await controller.runOnce();
      assert.deepEqual(checkedKeys.shift(), expectedCallers.length ? [pem] : []);
      const result = await db.query(`select target_app_id, method, path,
        callers_hash=sha256(convert_to($3::jsonb::text,'UTF8')) as matches
        from amux.app_api_direct_routes where environment_id=$1 and generation=$2`,
      [environment, generation, JSON.stringify(expectedCallers)]);
      assert.deepEqual(result.rows, expectedCallers.length ? [{ target_app_id: target, method: 'GET', path, matches: true }] : []);
      assert.equal(routes.size, expectedCallers.length ? 1 : 0);
      const release = await db.query(`select generation::integer from amux.app_api_gateway_releases
        where environment_id=$1 and generation=$2 and direct_routes_hash is not null`, [environment, generation]);
      assert.deepEqual(release.rows, [{ generation }]);
    }
    const grant = await put(0, [caller, otherCaller]);
    assert.deepEqual(await put(0, [caller, otherCaller]), grant);
    await apply(grant.desiredGeneration, [caller, otherCaller]);
    const revoked = await put(grant.version, [otherCaller]);
    await apply(revoked.desiredGeneration, [otherCaller]);
    const disabled = await put(revoked.version, []);
    await apply(disabled.desiredGeneration, []);
    assert.deepEqual((await db.query('select * from amux.app_api_direct_routes')).rows, []);
  } finally {
    await db.close();
  }
});
