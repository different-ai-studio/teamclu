import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
import { createBoundedPublisherControlPlane } from '../../src/lib/app-api/bounded-publisher-control-plane.js';
import { createApp } from '../../src/app.js';
import { createStageOnePublisher } from '../../src/lib/app-api/publisher-control-plane.js';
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
const gatewayHost = 'continuous-target.test';
const boundedPath = '/internal/api/v1/stage-one-qa';
const proxy = 'http://127.0.0.1:8000';

for (const mode of ['continuous', 'bounded'] as const) test(`${mode} publisher applies and withdraws a real Kong route`, {
  skip: process.env.STAGE_ONE_KONG_INTEGRATION !== '1',
  timeout: 90_000,
}, async () => {
  const keys = process.env.STAGE_ONE_KONG_FIXTURE_KEYS;
  const publicKey = process.env.STAGE_ONE_KONG_FIXTURE_PUBLIC_KEY;
  assert.ok(keys && publicKey, 'set isolated fixture key paths');
  const bounded = mode === 'bounded';
  const path = bounded ? boundedPath : '/internal/api/v1/items';
  const db = new PGlite();
  const state = await mkdtemp(join(tmpdir(), 'stage-one-publisher-'));
  let server: ReturnType<typeof serve> | undefined;
  let privateServer: ReturnType<typeof serve> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const env = {
    PATH: process.env.PATH,
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true',
    APP_API_GATEWAY_ENVIRONMENT_ID: environment,
    APP_API_RUNTIME_SERVICE_ID: 'kong-integration',
    APP_API_RUNTIME_SERVICE_TOKEN: randomBytes(32).toString('base64url'),
    APP_API_STAGE_ONE_PUBLISHER_INVENTORY: JSON.stringify({ [target]: { gatewayHost, upstreamOrigin: origin } }),
    APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };

  async function rpc(name: string, args: Record<string, unknown>, data: Pick<PGlite, 'query'> = db) {
    if (!/^app_api_stage_one_[a-z_]+$/.test(name)) throw Error('unexpected fixture RPC');
    const entries = Object.entries(args);
    const call = `amux.${name}(${entries.map(([key], i) => `${key} => $${i + 1}`).join(',')})`;
    const sql = name.endsWith('_claim') ? `select * from ${call}` : `select ${call} as value`;
    const { rows } = await data.query<Record<string, unknown>>(sql, entries.map(([, value]) => value));
    return name.endsWith('_claim') ? rows : rows[0].value;
  }
  function callProxy(method: string, pathname: string, auth?: string) {
    // Use raw HTTP to preserve the authority independently of the loopback dial.
    return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
      const req = request(proxy + pathname, {
        method,
        headers: { Host: gatewayHost, ...(auth ? { Authorization: auth } : {}) },
        signal: AbortSignal.timeout(3000),
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end();
    });
  }
  async function waitForProxyStatus(status: number, auth: string) {
    // Admin readback and proxy worker visibility are distinct in PostgreSQL mode.
    let lastStatus: number | undefined;
    for (let attempt = 0; attempt < 80; attempt++) {
      const response = await callProxy('GET', path, auth);
      if (response.status === status) return response;
      lastStatus = response.status;
      await delay(125);
    }
    assert.fail(`Kong proxy did not converge to HTTP ${status} (last status ${lastStatus})`);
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
    if (bounded) {
      await db.exec(await readFile(new URL('../fixtures/app-api-stage-one/kong/receipt-schema.sql', import.meta.url), 'utf8'));
      await db.exec(await readFile(new URL('../../../supabase/migrations/20261223100000_app_api_stage_one_deploy_receipts.sql', import.meta.url), 'utf8'));
    }
    await db.query("insert into amux.app_api_environments(id,name) values ($1,'kong-integration')", [environment]);
    await db.query('update amux.apps set fc_endpoint=$1 where id=$2', [origin, target]);
    if (!bounded) await db.query(`insert into amux.apps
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
      const credential = await db.query<{ id: string; username: string }>(
        'select id,username from amux.app_api_ensure_caller($1,$2,$3,$4)',
        [environment, appId, `integration-caller-${appId}`, ciphertext],
      );
      if (bounded) {
        const { attempt, revision } = await finalizeFixtureDeploy(appId, {
          id: credential.rows[0].id, revision: 1, ciphertextHash: digest(ciphertext).digest('hex'),
        }, null);
        assert.deepEqual((await db.query(`select deployed_revision,deployed_app_revision,deployed_attempt_id
          from amux.app_api_callers where id=$1`, [credential.rows[0].id])).rows,
        [{ deployed_revision: 1, deployed_app_revision: revision, deployed_attempt_id: attempt }]);
      } else {
        await db.query('select amux.app_api_ack_caller_deploy($1,$2,1,$3)', [environment, appId, 'deploy-1']);
      }
      return 'Basic ' + Buffer.from(credential.rows[0].username + ':' + secret).toString('base64');
    }
    const auth = await seedCaller(caller);
    const otherAuth = bounded ? '' : await seedCaller(otherCaller);
    const pem = await readFile(publicKey, 'utf8');
    const keyId = target + '-v1';
    await db.query(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem)
      values ($1,$2,$3,$4,$5)`, [environment, uuid(1), target, keyId, pem]);
    let keyAppRevision = 'deploy-1';
    if (bounded) {
      const { e, kty, n } = createPublicKey(pem).export({ format: 'jwk' });
      const thumbprint = digest(JSON.stringify({ e, kty, n })).digest('base64url');
      const { attempt, revision } = await finalizeFixtureDeploy(target, null, { keyId, revision: 1, pemHash: digest(pem).digest('hex'), thumbprint });
      keyAppRevision = revision;
      assert.deepEqual((await db.query(`select signing_key_id,public_key_thumbprint
        from amux.app_api_stage_one_deploy_receipts where attempt_id=$1`, [attempt])).rows,
      [{ signing_key_id: keyId, public_key_thumbprint: thumbprint }]);
    }
    // Fixture-only proof of protected key readiness. The local Kong and App both use this fresh key pair.
    await db.query(`update amux.app_api_signing_keys set deployed_revision=1,deployed_app_revision=$3
      where environment_id=$1 and app_id=$2`, [environment, target, keyAppRevision]);
    const app = createApp({
      stageOnePublisher: bounded ? null : createStageOnePublisher(env, () => rpc),
      stageOneManagement: { environmentId: environment, ...(bounded ? { appAllowlist: new Set([caller, target]) } : {}) },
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
    let listen!: (port: number) => void;
    const port = new Promise<number>(resolve => { listen = resolve; });
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, addr => listen(addr.port));
    const base = `http://127.0.0.1:${await port}`;
    async function put(version: number, callerAppIds: string[], actor = 'fixture-admin', status = 200) {
      const res = await fetch(`${base}/v1/apps/${target}/internal-api/routes/${route}`, {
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
    const missing = await callProxy('GET', path, auth);
    assert.equal(missing.status, 404, 'start with a fresh Kong fixture');
    assert.equal(JSON.parse(missing.text).message, 'no Route matched with those values');
    if (bounded) {
      const before = await db.query('select generation from amux.app_api_environments where id=$1', [environment]);
      await put(0, [caller], 'fixture-member', 403);
      assert.deepEqual((await db.query('select generation from amux.app_api_environments where id=$1', [environment])).rows, before.rows);
    }
    const grant = await put(0, bounded ? [caller] : [caller, otherCaller]);
    const runId = randomUUID();
    const cutoff = new Date(Date.now() + 70_000).toISOString();
    const generations = [grant.desiredGeneration, grant.desiredGeneration + 1] as const;
    let feedOrigin = base;
    if (bounded) {
      const shared = await fetch(base + '/internal/app-api/stage-one/claim', { method: 'POST' });
      assert.equal(shared.status, 404, 'ordinary Cloud API has no publisher feed');
      const feed = createBoundedPublisherControlPlane({
        env,
        scope: { environmentId: environment, runId, callerAppId: caller, targetAppId: target,
          method: 'GET', path: boundedPath, generations, cutoff },
        createRpc: () => async (name, args) => {
          if (name !== 'app_api_stage_one_publisher_claim') return rpc(name, args);
          return db.transaction(async tx => {
            // This dedicated local database uses the same environment lock as the production SQL claim.
            const { rows: [current] } = await tx.query<{ generation: number }>(
              'select generation::integer from amux.app_api_environments where id=$1 for update', [environment],
            );
            if (!current || !generations.includes(current.generation)) throw Error('outside QA generation scope');
            const jobs = await rpc(name, args, tx) as Record<string, unknown>[];
            assert.ok(jobs.every(job => job.app_id === target && job.lease_owner === runId &&
              Number(job.generation) === current.generation), 'roll back claims outside QA scope');
            return jobs;
          });
        },
      });
      const privatePort = await new Promise<number>(resolve => {
        privateServer = serve({ fetch: feed.fetch, hostname: '127.0.0.1', port: 0 }, addr => resolve(addr.port));
      });
      feedOrigin = `http://127.0.0.1:${privatePort}`;
    }
    const [entry, ...args] = bounded
      ? ['publish-once.js', environment, runId, cutoff, ...generations.map(String)]
      : ['main.js', 'publish'];
    const qaEnv = {
      PATH: process.env.PATH,
      APP_API_STAGE_ONE_ENABLED: 'false',
      APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'false',
      APP_API_RUNTIME_QA_ENVIRONMENT_ID: environment,
      APP_API_RUNTIME_QA_SERVICE_ID: env.APP_API_RUNTIME_SERVICE_ID,
      APP_API_RUNTIME_QA_SERVICE_TOKEN: env.APP_API_RUNTIME_SERVICE_TOKEN,
      APP_API_RUNTIME_QA_CONTROL_PLANE_URL: feedOrigin,
      APP_API_RUNTIME_QA_STATE_DIRECTORY: state,
      APP_API_RUNTIME_QA_SIGNING_KEY_DIRECTORY: keys,
    };
    child = spawn(process.execPath, [
      fileURLToPath(new URL('../../../app-api-runtime/dist/' + entry, import.meta.url)), ...args,
    ], {
      env: bounded ? qaEnv : {
        ...env,
        APP_API_RUNTIME_CONTROL_PLANE_URL: base,
        APP_API_RUNTIME_STATE_DIRECTORY: state,
        APP_API_RUNTIME_SIGNING_KEY_DIRECTORY: keys,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const exited = once(child, 'exit');
    async function waitForRelease(generation: number) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const result = await db.query<{ snapshot_hash: string }>(`select snapshot_hash from amux.app_api_gateway_releases
          where environment_id=$1 and generation=$2`, [environment, generation]);
        if (result.rows.length === 1) {
          assert.match(result.rows[0].snapshot_hash, /^[a-f0-9]{64}$/);
          return result.rows[0].snapshot_hash;
        }
        assert.equal(child?.exitCode, null, 'publisher exited before acknowledging release');
        await delay(250);
      }
      assert.fail(`publisher did not acknowledge generation ${generation}`);
    }
    const grantedHash = await waitForRelease(grant.desiredGeneration);
    const allowed = await waitForProxyStatus(200, auth);
    assert.deepEqual(JSON.parse(allowed.text), { caller, verified: true });
    assert.equal((await callProxy('GET', path)).status, 401);
    assert.equal((await callProxy('HEAD', path, auth)).status, 404);
    assert.equal((await callProxy('GET', path + '/other', auth)).status, 404);

    if (bounded) {
      const identity = Buffer.from(auth.slice(6), 'base64').toString().split(':', 1)[0];
      const wrongPassword = 'Basic ' + Buffer.from(identity + ':' + randomBytes(32).toString('base64url')).toString('base64');
      assert.equal((await callProxy('GET', path, wrongPassword)).status, 401);
      assert.deepEqual(await put(0, [caller]), grant, 'replayed PUT keeps the original version and generation');
      const disabled = await put(grant.version, []);
      assert.equal(disabled.desiredGeneration, grant.desiredGeneration + 1);
      assert.notEqual(await waitForRelease(disabled.desiredGeneration), grantedHash);
      await waitForProxyStatus(404, auth);
      for (let repeat = 0; repeat < 3; repeat++) {
        const response = await callProxy('GET', path, auth);
        assert.equal(response.status, 404);
        assert.equal(JSON.parse(response.text).message, 'no Route matched with those values');
      }
      assert.deepEqual(await exited, [0, null], 'bounded worker exits successfully after G2');
      const releases = await db.query(`select generation::integer from amux.app_api_gateway_releases
        where environment_id=$1 order by generation`, [environment]);
      assert.deepEqual(releases.rows, [{ generation: grant.desiredGeneration }, { generation: disabled.desiredGeneration }]);
      return;
    }

    const second = await callProxy('GET', path, otherAuth);
    assert.equal(second.status, 200);
    assert.deepEqual(JSON.parse(second.text), { caller: otherCaller, verified: true });

    const revoked = await put(grant.version, [otherCaller]);
    await waitForRelease(revoked.desiredGeneration);
    await waitForProxyStatus(403, auth);
    const stillAllowed = await callProxy('GET', path, otherAuth);
    assert.equal(stillAllowed.status, 200);
    assert.deepEqual(JSON.parse(stillAllowed.text), { caller: otherCaller, verified: true });

    const disabled = await put(revoked.version, []);
    await waitForRelease(disabled.desiredGeneration);
    await waitForProxyStatus(404, otherAuth);
    assert.ok(disabled.desiredGeneration > revoked.desiredGeneration);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill('SIGTERM');
      const watchdog = setTimeout(() => child?.kill('SIGKILL'), 7000);
      try { await stopped; } finally { clearTimeout(watchdog); }
    }
    await Promise.all([server, privateServer].map(listener => listener &&
      new Promise<void>(resolve => listener.close(() => resolve()))));
    await db.close();
    await rm(state, { recursive: true, force: true });
  }
});
