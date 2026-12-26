import assert from 'node:assert/strict';
import { test } from 'node:test';
import postgres from 'postgres';
import { parseBoundedPublisherDatabaseUrl } from '../../src/lib/app-api/bounded-publisher-postgres.js';

const environmentId = '00000000-0000-4000-8000-000000000101';
const database = 'teamclu_stage_one_qa_00000000000040008000000000000101';
const role = 'teamclu_stage_one_qa_publisher';
const password = 'synthetic-private-db-password';
const url = `postgresql://${role}:${password}@127.0.0.1:5544/${database}`;

test('bounded DB DSN is exact, dedicated, and literal IPv4 loopback', () => {
  assert.deepEqual(parseBoundedPublisherDatabaseUrl(url, environmentId), { database, password, port: 5544 });
  for (const dsn of [
    undefined, url.replace('127.0.0.1', 'localhost'), url.replace('127.0.0.1', '127.1'),
    url.replace('127.0.0.1', '[::1]'), url.replace(role, 'service_role'), url.replace(database, 'postgres'),
    url.replace(':5544', ''), url.replace(':5544', ':05544'), url + '?host=shared.test', url + '#fragment',
    url.replace(password, 'wrong'), url.replace('5544', '65536'),
  ]) assert.throws(() => parseBoundedPublisherDatabaseUrl(dsn, environmentId), { message: 'Invalid bounded publisher database configuration' });
});

test('native PG adapter fences claims and preserves native publication receipts', {
  skip: process.env.STAGE_ONE_BOUNDED_NATIVE_PG !== '1',
}, async () => {
  const { execFileSync, spawn } = await import('node:child_process');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { createConnection, createServer } = await import('node:net');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { fileURLToPath } = await import('node:url');
  const { openBoundedPublisherDatabase } = await import('../../src/lib/app-api/bounded-publisher-postgres.js');

  async function loopbackPort() {
    const listener = createServer();
    return new Promise<number>((resolve, reject) => {
      listener.once('error', reject).listen(0, '127.0.0.1', () => {
        const address = listener.address();
        assert.ok(address && typeof address !== 'string');
        listener.close(error => error ? reject(error) : resolve(address.port));
      });
    });
  }
  const port = await loopbackPort();
  const directory = await mkdtemp(join(tmpdir(), 'stage-one-bounded-pg-'));
  const pgData = join(directory, 'pg');
  const runId = '00000000-0000-4000-8000-000000000102';
  const callerAppId = '00000000-0000-4000-8000-000000000011';
  const targetAppId = '00000000-0000-4000-8000-000000000012';
  const teamId = '00000000-0000-4000-8000-000000000001';
  const cutoff = new Date(Date.now() + 6 * 60_000).toISOString();
  const scope = { environmentId, runId, callerAppId, targetAppId, generations: [1, 2] as const, cutoff };
  const pgArgs = ['-h', '127.0.0.1', '-p', String(port)];
  const nativeUrl = url.replace(':5544/', `:${port}/`);
  const base = { p_environment_id: environmentId };
  const command = (name: string, args: string[]) => execFileSync(name, args, { encoding: 'utf8', timeout: 15000 });
  const psql = (...args: string[]) => command('psql', [...pgArgs, '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', database, ...args]).trim();

  let started = false;
  let adapter: Awaited<ReturnType<typeof openBoundedPublisherDatabase>> | undefined;
  let heldDb: ReturnType<typeof postgres> | undefined;
  try {
    command('initdb', ['-D', pgData, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
    const hba = join(pgData, 'pg_hba.conf');
    await writeFile(hba, `host all ${role} 127.0.0.1/32 scram-sha-256\n` + await readFile(hba, 'utf8'));
    command('pg_ctl', ['-D', pgData, '-l', join(directory, 'pg.log'), '-o', `-h 127.0.0.1 -p ${port} -k ''`, '-w', 'start']);
    started = true;
    command('createdb', [...pgArgs, database]);
    for (const file of ['current-schema.sql', 'authorization-schema.sql']) {
      psql('-f', fileURLToPath(new URL(`../fixtures/app-api-stage-one/${file}`, import.meta.url)));
    }
    for (const file of [
      '20261125200000_app_platform_p2_expand', '20261223080000_app_api_stage_one_foundations',
      '20261223090000_app_api_stage_one', '20261223091000_app_api_stage_one_fencing',
    ]) psql('-f', fileURLToPath(new URL(`../../../supabase/migrations/${file}.sql`, import.meta.url)));
    psql('-c', `create role ${role} login password '${password}' valid until '${cutoff}';
      insert into amux.app_api_environments(id,name) values ('${environmentId}', 'bounded-test')`);
    psql('-v', `environment_id=${environmentId}`, '-v', `run_id=${runId}`,
      '-v', `caller_app_id=${callerAppId}`, '-v', `target_app_id=${targetAppId}`,
      '-v', 'first_generation=1', '-v', 'second_generation=2', '-v', `cutoff=${cutoff}`,
      '-f', fileURLToPath(new URL('../../sql/bounded-publisher-bootstrap.sql', import.meta.url)));

    await assert.rejects(openBoundedPublisherDatabase(nativeUrl, { ...scope, runId: targetAppId }), /database scope unavailable/);
    psql('-c', `alter role ${role} valid until 'infinity'`);
    await assert.rejects(openBoundedPublisherDatabase(nativeUrl, scope), /database scope unavailable/);
    psql('-c', `alter role ${role} valid until '${cutoff}'`);

    const feedPort = await loopbackPort();
    const serviceToken = Buffer.alloc(32, 42).toString('base64url');
    const child = spawn(process.execPath, ['--import', 'tsx',
      fileURLToPath(new URL('../../src/bounded-publisher-server.ts', import.meta.url)),
      String(feedPort), environmentId, runId, cutoff, '1', '2', callerAppId, targetAppId], {
      env: {
        ...process.env,
        APP_API_RUNTIME_QA_ENVIRONMENT_ID: environmentId,
        APP_API_RUNTIME_QA_DATABASE_URL: nativeUrl,
        APP_API_RUNTIME_QA_SERVICE_ID: 'native-pg-test',
        APP_API_RUNTIME_QA_SERVICE_TOKEN: serviceToken,
        APP_API_RUNTIME_QA_PUBLISHER_INVENTORY: JSON.stringify({
          [targetAppId]: { gatewayHost: 'bounded.test', upstreamOrigin: 'https://fixture.invalid' },
        }),
      },
      stdio: 'ignore',
    });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve([code, signal]));
    });
    let heldSocket: ReturnType<typeof createConnection> | undefined;
    let heldSocketClosed: Promise<void> | undefined;
    try {
      let response: Response | undefined;
      for (let attempt = 0; attempt < 40 && !response && child.exitCode === null; attempt++) {
        response = await fetch(`http://127.0.0.1:${feedPort}/internal/app-api/stage-one/claim`, {
          method: 'POST', headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ environmentId, serviceId: 'native-pg-test', leaseSeconds: 30, publisherInstance: runId }),
          signal: AbortSignal.timeout(500),
        }).catch(() => undefined);
        if (!response) await delay(100);
      }
      assert.equal(response?.status, 200);
      assert.deepEqual(await response.json(), { job: null });
      assert.equal((await fetch(`http://127.0.0.1:${feedPort}/v1/apps`)).status, 404);
      heldSocket = createConnection({ host: '127.0.0.1', port: feedPort });
      heldSocketClosed = new Promise(resolve => heldSocket!.once('close', () => resolve()));
      await new Promise<void>((resolve, reject) => {
        heldSocket!.once('error', reject);
        heldSocket!.once('connect', resolve);
      });
      heldSocket.write('POST /internal/app-api/stage-one/claim HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    } finally {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 4000);
      try {
        assert.deepEqual(await closed, [0, null]);
        await heldSocketClosed;
      } finally {
        clearTimeout(kill);
        heldSocket?.destroy();
      }
    }

    adapter = await openBoundedPublisherDatabase(nativeUrl, scope);
    const call = (operation: string, args: Record<string, unknown>) => adapter!.rpc(`app_api_stage_one_publisher_${operation}`, { ...base, ...args });
    const claim = () => call('claim', { p_owner: runId, p_lease_seconds: 30 }) as Promise<Array<{ id: string; lease_token: string; generation: number }>>;
    assert.deepEqual(await claim(), []);
    assert.equal(psql('-c', 'select stage_one_publisher_managed from amux.app_api_environments'), 'f');

    psql('-c', `update amux.app_api_environments set generation = 1;
      insert into amux.app_api_jobs(environment_id,team_id,app_id,generation)
      values ('${environmentId}','${teamId}','${callerAppId}',1)`);
    await assert.rejects(claim(), { name: 'Error' });
    assert.equal(psql('-c', 'select state from amux.app_api_jobs'), 'queued');
    assert.equal(psql('-c', 'select stage_one_publisher_managed from amux.app_api_environments'), 'f');
    psql('-c', `update amux.app_api_jobs set app_id = '${targetAppId}'`);

    const [job] = await claim();
    assert.equal(job.generation, 1);
    const lease = { p_job_id: job.id, p_generation: job.generation, p_lease_token: job.lease_token };
    heldDb = postgres(nativeUrl, { max: 1 });
    const sourceDefinition = psql('-c', "select pg_get_functiondef('amux.app_api_stage_one_publisher_source(uuid,bigint)'::regprocedure)");
    psql('-c', `create or replace function amux.app_api_stage_one_publisher_source(p_environment_id uuid,p_generation bigint)
      returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $fixture$
      select '${JSON.stringify({
        routes: [{ targetAppId, teamId, method: 'GET', path: '/internal/api/v1/stage-one-qa', callerAppIds: [callerAppId] }],
        callers: [{ appId: runId, teamId, environmentId, ciphertext: 'synthetic-out-of-scope' }],
      })}'::jsonb $fixture$`);
    await assert.rejects(heldDb`select teamclu_stage_one_qa.publisher_rpc(
      ${environmentId}::uuid, ${runId}::uuid, 'snapshot', ${job.id}::uuid, 1,
      ${job.lease_token}::uuid, null, null, null, null)`, { code: 'PQA01' });
    assert.equal(psql('-c', 'select (publisher_source_hash is null and publisher_read_lease is null) from amux.app_api_jobs'), 't');
    psql('-c', sourceDefinition);
    assert.deepEqual(await call('snapshot', lease), { routes: [], callers: [] });
    const hash = 'a'.repeat(64);
    assert.equal(await call('prepare', { ...lease, p_snapshot_hash: hash }), true);
    assert.equal(await call('renew', { ...lease, p_lease_seconds: 30 }), true);
    assert.equal(await call('finish', { ...lease, p_success: true, p_snapshot_hash: hash, p_error_code: null }), true);
    assert.equal(psql('-c', 'select generation from amux.app_api_gateway_releases'), '1');

    psql('-c', `update amux.app_api_jobs set publisher_source_hash = decode(repeat('ff',32),'hex') where generation=1`);
    await assert.rejects(claim(), { name: 'Error' });
    assert.equal(psql('-c', 'select generation from amux.app_api_environments'), '1');
    assert.equal(psql('-c', 'select count(*) from amux.app_api_jobs'), '1');
    psql('-c', 'update amux.app_api_environments set generation = 3');
    await assert.rejects(claim(), { name: 'Error' });

    await assert.rejects(heldDb`select from amux.app_api_stage_one_publisher_claim(
      ${environmentId}::uuid, ${runId}::text, 30)`, { code: '42501' });
    const [held] = await heldDb`select pg_backend_pid() as pid`;
    psql('-c', `update amux.app_api_environments set generation = 2;
      insert into amux.app_api_jobs(environment_id,team_id,app_id,generation)
      values ('${environmentId}','${teamId}','${targetAppId}',2);
      update teamclu_stage_one_qa.run_scope set cutoff = clock_timestamp() - interval '1 second'`);
    const [stillHeld] = await heldDb`select pg_backend_pid() as pid`;
    assert.equal(stillHeld.pid, held.pid);
    await assert.rejects(heldDb`select teamclu_stage_one_qa.publisher_rpc(
      ${environmentId}::uuid, ${runId}::uuid, 'claim', null, null, null, 30, null, null, null)`, { code: 'PQA01' });
    assert.equal(psql('-c', 'select state from amux.app_api_jobs where generation=2'), 'queued');
  } finally {
    await heldDb?.end({ timeout: 1 });
    await adapter?.close();
    try {
      if (started) command('pg_ctl', ['-D', pgData, '-m', 'immediate', '-w', 'stop']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
