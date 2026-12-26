import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const environment = uuid(101), otherEnvironment = uuid(102), caller = uuid(11), target = uuid(12);
const caller2 = uuid(21), target2 = uuid(22), route = uuid(301), route2 = uuid(302);
const migration = (name: string) => new URL(`../../../supabase/migrations/${name}.sql`, import.meta.url);

async function setup() {
  const db = new PGlite();
  try {
    for (const file of ['current-schema.sql', 'authorization-schema.sql']) {
      await db.exec(await readFile(new URL(`../fixtures/app-api-stage-one/${file}`, import.meta.url), 'utf8'));
    }
    for (const file of [
      '20261125200000_app_platform_p2_expand',
      '20261223080000_app_api_stage_one_foundations',
      '20261223090000_app_api_stage_one',
      '20261223091000_app_api_stage_one_fencing',
    ]) await db.exec(await readFile(migration(file), 'utf8'));
    await db.exec(`
      insert into amux.app_api_environments(id,name) values ('${environment}','test'),('${otherEnvironment}','other');
      insert into amux.apps(id,team_id,org_id,created_by_actor_id,created_by_user_id,app_code,fc_status,fc_endpoint,deployed_revision)
      values ('${target2}','${uuid(2)}','${uuid(2)}','${uuid(403)}','${uuid(203)}','a-0123456789ae','live','https://fixture2.invalid','deploy-1');
    `);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function scalar(db: PGlite, expression: string, values: unknown[] = []) {
  const { rows } = await db.query<{ value: any }>(`select ${expression} value`, values);
  return rows[0].value;
}

async function grantRoute(db: PGlite, e: string, a: string, b: string, r: string, t: number) {
  await db.query('select amux.app_api_ensure_caller($1,$2,$3,$4)', [e, a, r, 'only-exact-kind']);
  await db.query('select amux.app_api_ack_caller_deploy($1,$2,1,$3)', [e, a, 'deploy-1']);
  await db.query(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem,deployed_revision,deployed_app_revision)
    values ($1,$2,$3,$4,'-----BEGIN PUBLIC KEY----- test',1,'deploy-1')`, [e, uuid(t), b, `${b}-v1`]);
  await db.query('select amux.app_api_stage_one_put_route($1,$2,$3,$4,0,$5,$6)',
    [uuid(t === 1 ? 201 : 203), e, b, r, { method: 'GET', path: '/internal/api/v1/items', enabled: true, callerAppIds: [a] }, r]);
}

async function claim(db: PGlite, publisher = 'publisher-1', e = environment) {
  const { rows } = await db.query<Record<string, any>>('select * from amux.app_api_stage_one_publisher_claim($1,$2,60)', [e, publisher]);
  return rows[0];
}

function args(job: Record<string, any>) { return [job.environment_id, job.id, job.generation, job.lease_token]; }
const snapshot = (db: PGlite, a: unknown[]) => scalar(db, 'amux.app_api_stage_one_publisher_snapshot($1,$2,$3,$4)', a);
const prepare = (db: PGlite, a: unknown[], hash: string) => scalar(db, 'amux.app_api_stage_one_publisher_prepare($1,$2,$3,$4,$5)', [...a, hash]);
const finish = (db: PGlite, a: unknown[], hash?: string) => scalar(db, 'amux.app_api_stage_one_publisher_finish($1,$2,$3,$4,$5,$6,$7)', [...a, hash !== undefined, hash ?? null, hash === undefined ? 'PUBLISH_FAILED' : null]);
const hash = 'a'.repeat(64), changed = 'b'.repeat(64);

test('current leased generation snapshots all teams, exact enabled grants and exact credential kinds', async () => {
  const db = await setup();
  try {
    await grantRoute(db, environment, caller, target, route, 1);
    await grantRoute(db, environment, caller2, target2, route2, 2);
    await grantRoute(db, otherEnvironment, caller, target, uuid(303), 1);
    await db.query('insert into amux.app_secrets(app_id,kind,ciphertext) values($1,$2,$3)', [caller, 'storage_token', 'unrelated-secret']);
    const job = await claim(db);
    const all = await snapshot(db, args(job));
    assert.deepEqual(all.routes.map((row: any) => row.targetAppId), [target, target2]);
    assert.deepEqual(all.callers.map((row: any) => row.ciphertext), ['only-exact-kind', 'only-exact-kind']);
    assert.ok(!JSON.stringify(all).includes('unrelated-secret'));
    assert.equal(await snapshot(db, [otherEnvironment, ...args(job).slice(1)]), null);
    assert.equal(await snapshot(db, [...args(job).slice(0, 3), uuid(999)]), null);

    await db.query('update amux.app_api_signing_keys set deployed_app_revision=$1 where environment_id=$2 and app_id=$3', ['stale', environment, target]);
    const reduced = await claim(db);
    assert.deepEqual((await snapshot(db, args(reduced))).routes.map((row: any) => row.targetAppId), [target2]);
    await db.query('update amux.app_api_callers set deployed_app_revision=$1 where environment_id=$2 and app_id=$3', ['stale', environment, caller2]);
    const empty = await claim(db);
    assert.deepEqual(await snapshot(db, args(empty)), { routes: [], callers: [] });
    await db.query('update amux.apps set fc_status=$1 where id=$2', ['idle', target]);
    assert.equal(await snapshot(db, args(job)), null);
    assert.equal(await prepare(db, args(job), hash), false);
    assert.equal(await finish(db, args(job), hash), false);
    assert.ok((await claim(db)).generation > job.generation);
  } finally { await db.close(); }
});

test('lease fencing, pin, failure backoff and same-hash replacement instance replay are durable', async () => {
  const db = await setup();
  try {
    await grantRoute(db, environment, caller, target, route, 1);
    const first = await claim(db);
    assert.equal(await claim(db, 'publisher-2'), undefined);
    assert.equal(await finish(db, args(first), hash), false);
    assert.equal(await scalar(db, 'amux.app_api_finish($1,$2,$3,$4,true,$5,null)', [...args(first), hash]), false);
    assert.equal(await finish(db, args(first)), true);
    assert.equal(await claim(db), undefined);
    await db.exec('update amux.app_api_jobs set publisher_retry_at=clock_timestamp()');
    const retry = await claim(db);
    assert.notEqual(retry.lease_token, first.lease_token);
    assert.equal(await prepare(db, args(first), hash), false);
    assert.equal(await prepare(db, args(retry), hash), false);
    assert.ok(await snapshot(db, args(retry)));
    assert.equal(await prepare(db, args(retry), hash), true);
    assert.equal(await prepare(db, args(retry), hash), true);
    assert.equal(await prepare(db, args(retry), changed), false);
    assert.equal(await finish(db, args(retry), changed), false);
    assert.equal(await scalar(db, 'amux.app_api_renew($1,$2,$3,$4,60)', args(retry)), false);
    assert.equal(await scalar(db, 'amux.app_api_stage_one_publisher_renew($1,$2,$3,$4,60)', args(retry)), true);

    await db.exec("update amux.app_api_jobs set lease_until=clock_timestamp() - interval '1 second'");
    assert.equal(await finish(db, args(retry), hash), false);
    const expiredRetry = await claim(db);
    assert.ok(await snapshot(db, args(expiredRetry)));
    assert.equal(await prepare(db, args(expiredRetry), changed), false);
    assert.equal(await finish(db, args(expiredRetry), hash), false);
    assert.equal(await prepare(db, args(expiredRetry), hash), true);
    assert.equal(await finish(db, args(expiredRetry), hash), true);
    assert.equal(await finish(db, args(expiredRetry), hash), true);
    assert.equal(await finish(db, args(expiredRetry), changed), false);
    assert.equal(await finish(db, args(retry), hash), false);
    assert.equal(await scalar(db, "(select count(*)::int from amux.app_api_audit_events where event_code='JOB_SUCCEEDED')"), 1);
    assert.equal(await claim(db), undefined);

    const replacement = await claim(db, 'publisher-2');
    assert.equal(replacement.generation, retry.generation);
    assert.ok(await snapshot(db, args(replacement)));
    assert.equal(await finish(db, args(expiredRetry), hash), false);
    assert.equal(await finish(db, args(replacement), hash), false);
    assert.equal(await prepare(db, args(replacement), changed), false);
    assert.equal(await prepare(db, args(replacement), hash), true);
    assert.equal(await finish(db, args(replacement), hash), true);
    assert.equal(await claim(db, 'publisher-2'), undefined);
    assert.equal(await scalar(db, '(select publisher_instance from amux.app_api_gateway_releases)'), 'publisher-2');
  } finally { await db.close(); }
});

test('startup marks a publisher-managed environment and restricts all private RPCs to service role', async () => {
  const db = await setup();
  try {
    assert.equal(await claim(db), undefined);
    await grantRoute(db, environment, caller, target, route, 1);
    await grantRoute(db, otherEnvironment, caller, target, route2, 1);
    assert.equal((await db.query('select * from amux.app_api_claim($1,$2,60)', [environment, 'legacy'])).rows.length, 0);
    const { rows: [legacy] } = await db.query<Record<string, any>>('select * from amux.app_api_claim($1,$2,60)', [otherEnvironment, 'legacy']);
    assert.equal(await scalar(db, 'amux.app_api_finish($1,$2,$3,$4,true,$5,null)', [...args(legacy), hash]), true);
    await db.query("select amux.app_api_enqueue($1,$2,'legacy-handover')", [otherEnvironment, caller]);
    const { rows: [handingOver] } = await db.query<Record<string, any>>('select * from amux.app_api_claim($1,$2,60)', [otherEnvironment, 'legacy']);
    assert.equal(await claim(db, 'publisher-1', otherEnvironment), undefined);
    assert.equal(await scalar(db, 'amux.app_api_lease_valid($1,$2,$3,$4)', args(handingOver)), false);
    assert.equal(await scalar(db, 'amux.app_api_finish($1,$2,$3,$4,true,$5,null)', [...args(handingOver), hash]), false);
    const job = await claim(db);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      for (const name of ['claim', 'snapshot', 'prepare', 'renew', 'finish']) {
        assert.equal(await scalar(db, `(select has_function_privilege(current_user,p.oid,'EXECUTE')
          from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='amux' and p.proname=$1)`, [`app_api_stage_one_publisher_${name}`]), false);
      }
    }
    await db.exec('set role service_role');
    assert.equal((await snapshot(db, args(job))).routes.length, 1);
    assert.equal(await prepare(db, args(job), hash), true);
    assert.equal(await finish(db, args(job), hash), true);
  } finally { await db.close(); }
});

test('legacy succeeded takeover creates a fresh job while preserving prior release history', async () => {
  const db = await setup();
  try {
    await grantRoute(db, environment, caller, target, route, 1);
    const { rows: [legacy] } = await db.query<Record<string, any>>('select * from amux.app_api_claim($1,$2,60)', [environment, 'legacy']);
    assert.equal(await scalar(db, 'amux.app_api_finish($1,$2,$3,$4,true,$5,null)', [...args(legacy), hash]), true);
    const takeover = await claim(db);
    assert.ok(takeover && Number(takeover.generation) === Number(legacy.generation) + 1);
    assert.equal(await scalar(db, '(select count(*)::int from amux.app_api_gateway_releases)'), 1);
    assert.equal(await scalar(db, '(select state from amux.app_api_jobs where id=$1)', [legacy.id]), 'succeeded');
    assert.equal(await scalar(db, "(select count(*)::int from amux.app_api_audit_events where generation=$1 and event_code='JOB_QUEUED')", [takeover.generation]), 1);
  } finally { await db.close(); }
});

test('readiness and exact sealed inputs invalidate stale proof before prepare, renew, finish and on claim', async () => {
  const db = await setup();
  try {
    await grantRoute(db, environment, caller, target, route, 1);
    const original = await claim(db);
    assert.equal((await snapshot(db, args(original))).routes.length, 1);

    // Caller readiness disappears after snapshot delivery, before prepare.
    await db.query('update amux.app_api_callers set deployed_app_revision=$1 where environment_id=$2 and app_id=$3', ['stale', environment, caller]);
    assert.equal(await prepare(db, args(original), hash), false);
    assert.equal(await snapshot(db, args(original)), null);
    const withdrawal = await claim(db);
    assert.equal(Number(withdrawal.generation), Number(original.generation) + 1);
    assert.deepEqual(await snapshot(db, args(withdrawal)), { routes: [], callers: [] });
    assert.equal(await prepare(db, args(withdrawal), changed), true);
    assert.equal(await finish(db, args(withdrawal), changed), true);

    // A caller ACK changes a successful generation. The same publisher must see new work.
    await db.query('select amux.app_api_ack_caller_deploy($1,$2,1,$3)', [environment, caller, 'deploy-1']);
    assert.equal(await finish(db, args(withdrawal), changed), false);
    const restored = await claim(db);
    assert.equal(Number(restored.generation), Number(withdrawal.generation) + 1);
    assert.equal((await snapshot(db, args(restored))).routes.length, 1);
    assert.equal(await prepare(db, args(restored), hash), true);
    assert.equal(await scalar(db, 'amux.app_api_lease_valid($1,$2,$3,$4)', args(restored)), false);
    assert.equal(await scalar(db, 'amux.app_api_stage_one_publisher_renew($1,$2,$3,$4,60)', args(restored)), true);

    // Signing readiness disappears after prepare.
    await db.query('update amux.app_api_signing_keys set deployed_app_revision=$1 where environment_id=$2 and app_id=$3', ['stale', environment, target]);
    assert.equal(await scalar(db, 'amux.app_api_stage_one_publisher_renew($1,$2,$3,$4,60)', args(restored)), false);
    assert.equal(await finish(db, args(restored), hash), false);
    const keyWithdrawal = await claim(db);
    assert.deepEqual(await snapshot(db, args(keyWithdrawal)), { routes: [], callers: [] });

    await db.query('update amux.app_api_signing_keys set deployed_app_revision=$1 where environment_id=$2 and app_id=$3', ['deploy-1', environment, target]);
    const resealed = await claim(db);
    assert.equal((await snapshot(db, args(resealed))).callers[0].ciphertext, 'only-exact-kind');
    await db.query("update amux.app_secrets set ciphertext='updated-exact-kind' where app_id=$1", [caller]);
    assert.equal(await prepare(db, args(resealed), hash), false);
    const fresh = await claim(db);
    assert.equal((await snapshot(db, args(fresh))).callers[0].ciphertext, 'updated-exact-kind');
    assert.equal(await scalar(db, '(select count(*)::int from amux.app_api_gateway_releases)'), 1);
    assert.equal(await scalar(db, "(select count(*)::int from amux.app_api_audit_events where generation=$1 and event_code='JOB_QUEUED')", [fresh.generation]), 1);
  } finally { await db.close(); }
});
