import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';
import { environmentOperations } from '../../src/lib/app-environments/operations.js';

// Run after app_api_b1_compat.sh in the same isolated Lima PG17 fixture.
// No PostgREST, gateway, deployment provider or external database credentials.
const container = process.env.B1_COMPAT_CONTAINER;
test('B2 operation survives the B1.API owner swap, new grants stay closed before it', { skip: !container }, async t => {
  assert.equal(process.env.A1_DISPOSABLE_DATABASE, '1');
  const docker = 'sudo -n /var/tmp/stage1-docker/docker/docker --host unix:///var/tmp/teamclu-stage1-db-rehearsal/docker.sock';
  assert.match(container!, /^compat5-[a-z0-9]+$/);
  const proc = spawn('ssh', ['-F', '/tmp/teamclu-stage1-lima/stage1/ssh.config', '-o', 'BatchMode=yes', 'lima-stage1',
    `test "$(${docker} inspect --format '{{.HostConfig.NetworkMode}}' ${container})" = none && ` +
    `${docker} exec -i -w /work/services/supabase/tests -e PGHOST=/var/run/postgresql -e PGUSER=supabase_admin ` +
    `-e PGDATABASE=postgres ${container} sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD"; exec psql -XqtA -w -v ON_ERROR_STOP=1'`]);
  const closed = once(proc, 'close');
  t.after(async () => {
    proc.stdin.end();
    assert.equal((await closed)[0], 0);
  });
  proc.stderr.on('data', data => {
    const code = String(data).match(/ERROR:\s+([0-9A-Z]{5}):/);
    if (code) t.diagnostic('SQLSTATE ' + code[1]);
  });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const tag = randomUUID();
  async function sql(setup: string, expression: string) {
    proc.stdin.write(setup + "\nselect '" + tag + "'||to_jsonb(" + expression + ")::text;\n");
    for (;;) {
      const { done, value } = await lines.next();
      if (done) assert.fail('Missing local SQL result');
      if (value.startsWith(tag)) return JSON.parse(value.slice(tag.length));
    }
  }
  const ids = await sql(String.raw`\set VERBOSITY verbose
begin;
\i ../manual/hangzhou-dev/app-api-b1-restore.sql
select no_plan();
\i fixtures/app_api_1b.sql
\set name_a Test
\set name_b Prod
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','Prod','main'),(:'b','Test','main');
set local role service_role;`, "jsonb_build_array(:'admin',:'a',:'ea',:'b',:'eb')");
  const [user, appId, environmentId, targetAppId, targetAppEnvironmentId] = ids;
  const checks: boolean[] = [];
  let transactions = 0, otherQueries = 0;
  const config: NodeJS.ProcessEnv = { APP_API_B1_DATABASE_URL: 'postgres://unused/local' };
  const repo = makeB1GrantRepo(async () => ({ data: { user: { id: user } } }), async (_, run) => {
    transactions++;
    return run(async (statement, params) => {
      // Stop before identity resolution. No credentials or probe are needed.
      if (params.length > 0) {
        otherQueries++;
        throw new Error('stop after readiness checks');
      }
      const rows = await sql('', '(select jsonb_agg(r) from (' + statement + ') r)');
      checks.push(rows[0].ready);
      return { rows };
    });
  }, config);
  const prepare = () => repo.prepareEnvironmentApiGrant({
    callerAppId: appId, callerAppEnvironmentId: environmentId, targetAppId, targetAppEnvironmentId,
    operationId: randomUUID(), method: 'GET', path: '/internal/api/v1/items',
  }, randomUUID());
  await assert.rejects(prepare(), { statusCode: 503 });
  assert.equal(transactions, 0);
  Object.assign(config, { APP_API_B1_ENABLED: 'true', APP_API_SCOPED_KONG_ENABLED: 'true',
    APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_SCOPED_EVIDENCE_TOKEN: randomBytes(32).toString('base64url') });
  await assert.rejects(prepare(), { statusCode: 503 });
  assert.deepEqual(checks, [true, false]);
  assert.equal(otherQueries, 0);
  // The B2 operations client is unchanged across the rollout. Exercise its
  // real argument serialization and validation with a local service-role RPC.
  const operations = (appId: string, environmentId: string) => environmentOperations({
    async rpc(name, args) {
      assert.equal(name, 'environment_operation');
      const params = Object.entries(args).map(([key, value]) => {
        assert.match(key, /^p_[a-z]+$/);
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return key + "=>'" + text.replaceAll("'", "''") + "'";
      });
      return { data: await sql('', 'amux.environment_operation(' + params.join(',') + ')'), error: null };
    },
  }, user, { appId, environmentId, mode: 'active' });
  const client = operations(appId, environmentId);
  const { revision } = await client.read({});
  const deploy = { token: randomUUID(), attemptId: randomUUID(), revision: 'abc', gitCommitSha: 'a'.repeat(40) };
  const begin = () => client.beginEnvironmentOperation('deploy', revision, 'compat', deploy);
  const original = await begin();
  assert.equal(await sql(String.raw`reset role;
\i ../manual/hangzhou-dev/app-api-b1-entrypoints.sql
set local role service_role;`, 'current_user'), 'service_role');
  await assert.rejects(prepare(), { statusCode: 503 });
  assert.deepEqual(checks, [true, false, true, true]);
  assert.equal(otherQueries, 1);
  assert.deepEqual(await begin(), original);
  await client.transition('assert', original);
  const sibling = operations(targetAppId, targetAppEnvironmentId);
  const next = await sibling.beginEnvironmentOperation('deploy', (await sibling.read({})).revision, 'compat',
    { ...deploy, token: randomUUID(), attemptId: randomUUID() });
  assert.notEqual(next.operationId, original.operationId);
  await sibling.transition('assert', next);
  assert.deepEqual(await sql('reset role;', `jsonb_build_array(
    (select count(*) from amux.app_environment_operations),
    (select count(*) from amux.app_api_deploy_scopes),
    (select count(*) from amux.app_api_environment_edges))`), [2, 0, 0]);
  // Closing the session rolls back both the fixture and the simulated swap.
});
