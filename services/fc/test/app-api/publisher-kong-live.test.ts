import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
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
const path = '/internal/api/v1/items';
const proxy = 'http://127.0.0.1:8000';

test('continuous publisher applies and withdraws a real Kong route', {
  skip: process.env.STAGE_ONE_KONG_INTEGRATION !== '1',
  timeout: 90_000,
}, async () => {
  const keys = process.env.STAGE_ONE_KONG_FIXTURE_KEYS;
  const publicKey = process.env.STAGE_ONE_KONG_FIXTURE_PUBLIC_KEY;
  assert.ok(keys && publicKey, 'set isolated fixture key paths');
  const db = new PGlite();
  const state = await mkdtemp(join(tmpdir(), 'stage-one-publisher-'));
  let server: ReturnType<typeof serve> | undefined;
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

  async function rpc(name: string, args: Record<string, unknown>) {
    if (!/^app_api_stage_one_[a-z_]+$/.test(name)) throw Error('unexpected fixture RPC');
    const entries = Object.entries(args);
    const call = `amux.${name}(${entries.map(([key], i) => `${key} => $${i + 1}`).join(',')})`;
    const sql = name.endsWith('_claim') ? `select * from ${call}` : `select ${call} as value`;
    const { rows } = await db.query<Record<string, unknown>>(sql, entries.map(([, value]) => value));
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
      '20261125200000_app_platform_p2_expand',
      '20261223080000_app_api_stage_one_foundations',
      '20261223090000_app_api_stage_one',
      '20261223091000_app_api_stage_one_fencing',
    ]) {
      await db.exec(await readFile(new URL(`../../../supabase/migrations/${file}.sql`, import.meta.url), 'utf8'));
    }
    await db.query("insert into amux.app_api_environments(id,name) values ($1,'kong-integration')", [environment]);
    await db.query('update amux.apps set fc_endpoint=$1 where id=$2', [origin, target]);
    await db.query(`insert into amux.apps
      (id,team_id,org_id,app_code,fc_status,fc_endpoint,deployed_revision,created_by_user_id,created_by_actor_id)
      values ($1,$2,$2,'a-0123456789af','live','https://fixture.invalid','deploy-1',$3,$4)`,
    [otherCaller, uuid(1), uuid(201), uuid(401)]);
    async function seedCaller(appId: string) {
      const secret = randomBytes(32).toString('base64url');
      const ciphertext = seal(callerCredentialKind(environment, appId), secret, env);
      const credential = await db.query<{ username: string }>(
        'select username from amux.app_api_ensure_caller($1,$2,$3,$4)',
        [environment, appId, `integration-caller-${appId}`, ciphertext],
      );
      await db.query('select amux.app_api_ack_caller_deploy($1,$2,1,$3)', [environment, appId, 'deploy-1']);
      return 'Basic ' + Buffer.from(credential.rows[0].username + ':' + secret).toString('base64');
    }
    const auth = await seedCaller(caller);
    const otherAuth = await seedCaller(otherCaller);
    await db.query(`insert into amux.app_api_signing_keys
      (environment_id,team_id,app_id,key_id,public_key_pem,deployed_revision,deployed_app_revision)
      values ($1,$2,$3,$4,$5,1,'deploy-1')`, [environment, uuid(1), target, target + '-v1', await readFile(publicKey, 'utf8')]);
    const app = createApp({
      stageOnePublisher: createStageOnePublisher(env, () => rpc),
      stageOneManagement: { environmentId: environment },
      createRepository: ({ accessToken }) => makeStageOneManagementRepo({
        getCurrentUser: async () => ({ data: { user: accessToken === 'fixture-admin' ? { id: uuid(201) } : null } }),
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
    async function put(version: number, callerAppIds: string[]) {
      const res = await fetch(`${base}/v1/apps/${target}/internal-api/routes/${route}`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer fixture-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': `fixture-route-${version}`,
        },
        body: JSON.stringify({
          environmentId: environment, expectedVersion: version,
          method: 'GET', path, callerAppIds, enabled: callerAppIds.length > 0,
        }),
      });
      assert.equal(res.status, 200);
      return await res.json() as { desiredGeneration: number; version: number };
    }
    assert.equal((await callProxy('GET', path, auth)).status, 404, 'start with a fresh Kong fixture');
    const grant = await put(0, [caller, otherCaller]);
    child = spawn(process.execPath, [
      fileURLToPath(new URL('../../../app-api-runtime/dist/main.js', import.meta.url)), 'publish',
    ], {
      env: {
        ...env,
        APP_API_RUNTIME_CONTROL_PLANE_URL: base,
        APP_API_RUNTIME_STATE_DIRECTORY: state,
        APP_API_RUNTIME_SIGNING_KEY_DIRECTORY: keys,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    async function waitForRelease(generation: number) {
      for (let attempt = 0; attempt < 120; attempt++) {
        assert.equal(child?.exitCode, null, 'publisher exited before acknowledging release');
        const result = await db.query(`select 1 from amux.app_api_gateway_releases
          where environment_id=$1 and generation=$2`, [environment, generation]);
        if (result.rows.length === 1) return;
        await delay(250);
      }
      assert.fail(`publisher did not acknowledge generation ${generation}`);
    }
    await waitForRelease(grant.desiredGeneration);
    const allowed = await waitForProxyStatus(200, auth);
    assert.deepEqual(JSON.parse(allowed.text), { caller, verified: true });
    assert.equal((await callProxy('GET', path)).status, 401);
    assert.equal((await callProxy('HEAD', path, auth)).status, 404);
    assert.equal((await callProxy('GET', path + '/other', auth)).status, 404);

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
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const watchdog = setTimeout(() => child?.kill('SIGKILL'), 7000);
      try { await exited; } finally { clearTimeout(watchdog); }
    }
    if (server) await new Promise<void>(resolve => server?.close(() => resolve()));
    await db.close();
    await rm(state, { recursive: true, force: true });
  }
});
