import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { lifecycleRpc } from '../src/lib/app-lifecycle.js';
import { makeAppsRepo } from '../src/lib/app-platform/service/apps.js';
const app = '00000000-0000-0000-0000-000000000001';
async function db() {
 const pg = new PGlite();
 await pg.exec(`create schema amux; create role service_role; create role authenticated; create role anon;
 create table amux.apps (id uuid primary key, fc_status text, fc_endpoint text, deploy_token text, deploy_started_at timestamptz, updated_at timestamptz, slug text, fc_function_name text, auth_mode text, oauth_client_id text);
 insert into amux.apps(id,fc_status,deploy_token,slug) values ('${app}','live','preflight','sample');`);
 const sql = await readFile(new URL('../../../services/supabase/migrations/20261005000000_app_undeploy_lifecycle.sql', import.meta.url),'utf8');
 await pg.exec(sql);
 await pg.exec(await readFile(new URL('../../../services/supabase/migrations/20261018000000_app_deploy_failure_cleanup.sql', import.meta.url),'utf8'));
 return pg;
}
test('undeploy atomically blocks deployment and revokes preflight, duplicates return same operation', async()=>{
 const pg=await db(); try {
 const first=await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null) as op`,[app]);
 const second=await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null) as op`,[app]);
 assert.equal(first.rows[0].op.id,second.rows[0].op.id);
 const row=(await pg.query<any>('select * from amux.apps')).rows[0];
 assert.equal(row.fc_status,'uninstalling'); assert.equal(row.deploy_token,null);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'deploy','other')`,[app]),/lifecycle_conflict/);
 await assert.rejects(pg.query(`update amux.apps set fc_status='live' where id=$1`,[app]),/lifecycle_conflict/);
 } finally {await pg.close();}
});
test('deployment owns lock before external calls; delete and uninstall cannot race it',async()=>{
 const pg=await db();try{
 await pg.query(`select amux.begin_app_lifecycle($1,'deploy','preflight')`,[app]);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'undeploy',null)`,[app]),/lifecycle_conflict/);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'delete',null)`,[app]),/lifecycle_conflict/);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'deploy','preflight')`,[app]),/lifecycle_conflict/);
 }finally{await pg.close();}
});
test('uncompleted provider call prevents lease reclamation and live writes',async()=>{
 const pg=await db();try{
 const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null) as op`,[app])).rows[0].op;
 const claim=(await pg.query<any>(`select amux.claim_app_undeploy($1) as op`,[op.id])).rows[0].op;
 assert.ok(claim.lease_owner);
 await pg.query(`update amux.app_lifecycle_operations set lease_until=now()-interval '1 hour', in_flight=true where id=$1`,[op.id]);
 assert.equal((await pg.query<any>(`select amux.claim_app_undeploy($1) as op`,[op.id])).rows[0].op,null);
 }finally{await pg.close();}
});

test('finished cleanup retains history and permits fresh deployment, failed cleanup remains locked',async()=>{
 const pg=await db();try{
 const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null) as op`,[app])).rows[0].op;
 let claimed=(await pg.query<any>(`select amux.claim_app_undeploy($1) as op`,[op.id])).rows[0].op;
 const steps:any=Object.fromEntries(['httpTrigger','originDomain','function','artifact','oauthClient'].map(k=>[k,{status:'succeeded'}]));
 steps.function={status:'failed',error:'AccessDenied'};
 await pg.query(`select amux.finish_app_undeploy($1,$2,$3)`,[op.id,claimed.lease_owner,steps]);
 assert.equal((await pg.query<any>('select fc_status from amux.apps')).rows[0].fc_status,'uninstall_failed');
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'deploy','preflight')`,[app]),/lifecycle_conflict/);
 await pg.query(`select amux.begin_app_lifecycle($1,'undeploy',null)`,[app]);
 claimed=(await pg.query<any>(`select amux.claim_app_undeploy($1) as op`,[op.id])).rows[0].op;
 steps.function={status:'succeeded'};
 await pg.query(`select amux.finish_app_undeploy($1,$2,$3)`,[op.id,claimed.lease_owner,steps]);
 const row=(await pg.query<any>('select * from amux.apps')).rows[0];assert.equal(row.fc_status,'uninstalled');assert.equal(row.undeploy_operation.status,'succeeded');
 await pg.query(`update amux.apps set deploy_token='fresh' where id=$1`,[app]);
 assert.ok((await pg.query<any>(`select amux.begin_app_lifecycle($1,'deploy','fresh') as op`,[app])).rows[0].op.id);
 }finally{await pg.close();}
});

test('origin route is captured atomically with the cleanup operation', async () => {
 const pg=await db(); try {
 const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null,'sample.origin.test') as op`,[app])).rows[0].op;
 assert.equal(op.snapshot.originDomain,'sample.origin.test');
 await assert.rejects(pg.query(`update amux.apps set fc_status=null where id=$1`,[app]),/lifecycle_conflict/);
 } finally {await pg.close();}
});

test('expired provider call is reported as unknown without releasing the fence', async () => {
 const pg=await db(); try {
 const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null) as op`,[app])).rows[0].op;
 await pg.query(`select amux.claim_app_undeploy($1)`,[op.id]);
 await pg.query(`update amux.app_lifecycle_operations set in_flight=true,lease_until=now()-interval '1 hour' where id=$1`,[op.id]);
 await pg.query(`select amux.report_expired_app_undeploy_calls()`);
 const row=(await pg.query<any>('select * from amux.apps')).rows[0];
 assert.equal(row.fc_status,'uninstall_failed'); assert.match(row.undeploy_operation.error,/unknown/);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'undeploy',null)`,[app]),/provider_outcome_unknown/);
 } finally {await pg.close();}
});

test('known delete failure permits serialized retry but active delete call remains fenced', async () => {
 const pg=await db(); try {
 const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'delete',null) as op`,[app])).rows[0].op;
 await pg.query(`update amux.app_lifecycle_operations set status='failed' where id=$1`,[op.id]);
 const retry=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'delete',null) as op`,[app])).rows[0].op;
 assert.equal(retry.id,op.id);
 await pg.query(`update amux.app_lifecycle_operations set in_flight=true where id=$1`,[op.id]);
 await assert.rejects(pg.query(`select amux.begin_app_lifecycle($1,'delete',null)`,[app]),/provider_outcome_unknown/);
 } finally {await pg.close();}
});

test('deploy_error clears attempt fields and finishes only its non-flight lifecycle atomically', async () => {
 for (const inFlight of [false, true]) {
  const pg=await db(); try {
   const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'deploy','preflight') as op`,[app])).rows[0].op;
   await pg.query(`update amux.apps set fc_status='awaiting_build',deploy_started_at=now()`);
   await pg.query(`update amux.app_lifecycle_operations set in_flight=$1 where id=$2`,[inFlight,op.id]);
   await pg.query(`update amux.apps set fc_status='deploy_error'`);
   const row=(await pg.query<any>('select * from amux.apps')).rows[0];
   assert.equal(row.deploy_token,null); assert.equal(row.deploy_started_at,null);
   assert.equal((await pg.query<any>('select status from amux.app_lifecycle_operations')).rows[0].status,inFlight?'pending':'succeeded');
  } finally {await pg.close();}
 }
});

test('a retry failing from deploy_error also clears its new token', async () => {
 const pg=await db(); try {
  await pg.query(`update amux.apps set fc_status='deploy_error'`);
  await pg.query(`update amux.apps set deploy_token='retry'`);
  await pg.query(`select amux.begin_app_lifecycle($1,'deploy','retry')`,[app]);
  await pg.query(`update amux.apps set fc_status='deploy_error'`);
  assert.equal((await pg.query<any>('select deploy_token from amux.apps')).rows[0].deploy_token,null);
  assert.equal((await pg.query<any>('select status from amux.app_lifecycle_operations')).rows[0].status,'succeeded');
 } finally {await pg.close();}
});

test('DELETE preflight requires App admin and cancels only its reservation before the lifecycle starts', async () => {
  const pg = await db();
  try {
    await pg.exec('grant usage on schema amux to service_role');
    let cancellations = 0;
    const api = createApp({
      createAuthRepository: () => ({}),
      createRepository: ({ accessToken }) => makeAppsRepo({
        getCurrentUser: async () => ({ data: { user: { id: accessToken } } }),
        supabase: {
          from(table: string) {
            assert.equal(table, 'apps');
            return { select: (columns: string) => ({
              in() {
                assert.match(columns, /default_environment_id/);
                return { error: { code: "42703", message: "column apps.default_environment_id does not exist" } };
              },
              eq: (column: string, appId: string) => ({
              async maybeSingle() {
                assert.equal(column, 'id');
                return { data: (await pg.query('select id from amux.apps where id=$1', [appId])).rows[0] };
              },
            }) }) };
          },
          async rpc(name: string) {
            assert.equal(name, 'caller_app_access');
            return { data: [{ level: accessToken === 'owner' ? 'admin' : 'read' }] };
          },
        },
        serviceRoleClient: async () => ({
          async rpc(name: string, args: { p_app_id: string; p_token: string }) {
            assert.equal(name, 'cancel_app_deploy_preflight');
            cancellations++;
            const data = await pg.transaction(async (tx) => {
              await tx.exec('set local role service_role');
              return (await tx.query<{ cancelled: boolean }>(
                'select amux.cancel_app_deploy_preflight($1,$2) as cancelled', [args.p_app_id, args.p_token],
              )).rows[0].cancelled;
            });
            return { data, error: null };
          },
        }),
      }),
    });
    const cancel = (deployToken: string, bearer?: string) => api.request(`/v1/apps/${app}/deploy/preflight`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ deployToken }),
    });
    const reservation = async () => (await pg.query('select fc_status,deploy_token from amux.apps')).rows[0];
    const assertCancellation = async (token: string, cancelled: boolean) => {
      const response = await cancel(token, 'owner');
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { cancelled });
    };

    assert.equal((await cancel('preflight')).status, 401);
    assert.equal((await cancel('preflight', 'reader')).status, 403);
    assert.equal(cancellations, 0);
    await assertCancellation('stale', false);
    assert.deepEqual(await reservation(), { fc_status: 'live', deploy_token: 'preflight' });
    await assertCancellation('preflight', true);
    assert.deepEqual(await reservation(), { fc_status: 'live', deploy_token: null });
    await assertCancellation('preflight', false);

    await pg.exec("update amux.apps set deploy_token='next'");
    await pg.query("select amux.begin_app_lifecycle($1,'deploy','next')", [app]);
    await assertCancellation('next', false);
    assert.deepEqual(await reservation(), { fc_status: 'live', deploy_token: 'next' });
  } finally {
    await pg.close();
  }
});

test('deploy_error never finishes a lifecycle with a different attempt token', async () => {
 const pg=await db(); try {
  await pg.query(`insert into amux.app_lifecycle_operations(app_id,kind,token) values ($1,'deploy','other-attempt')`,[app]);
  await pg.query(`update amux.apps set fc_status='deploy_error'`);
  assert.equal((await pg.query<any>('select status from amux.app_lifecycle_operations')).rows[0].status,'pending');
 } finally {await pg.close();}
});

test('a rejected failure write rolls back token and lifecycle cleanup together', async () => {
 const pg=await db(); try {
  await pg.query(`select amux.begin_app_lifecycle($1,'deploy','preflight')`,[app]);
  await pg.exec(`create function amux.reject_test_failure() returns trigger language plpgsql as $$ begin raise exception 'rollback probe'; end $$;
    create trigger zz_reject_test_failure after update of fc_status on amux.apps for each row execute function amux.reject_test_failure();`);
  await assert.rejects(pg.query(`update amux.apps set fc_status='deploy_error'`),/rollback probe/);
  assert.equal((await pg.query<any>('select deploy_token from amux.apps')).rows[0].deploy_token,'preflight');
  assert.equal((await pg.query<any>('select status from amux.app_lifecycle_operations')).rows[0].status,'pending');
 } finally {await pg.close();}
});

test('completed uninstall keeps immutable naming mode and exact code cleanup snapshot', async () => {
 const pg=await db();try {
  await pg.exec(await readFile(new URL('../../../services/supabase/migrations/20261026060936_apps_function_naming_mode.sql',import.meta.url),'utf8'));
  await pg.query(`delete from amux.apps where id=$1`,[app]);
  await pg.query(`insert into amux.apps(id,slug,fc_status,fc_function_name,function_naming_mode) values ($1,'renamed','live','a-p35cg2kk6bh3','app_code')`,[app]);
  const op=(await pg.query<any>(`select amux.begin_app_lifecycle($1,'undeploy',null,'a-p35cg2kk6bh3.origins.test') as op`,[app])).rows[0].op;
  assert.equal(op.snapshot.functionName,'a-p35cg2kk6bh3');assert.equal(op.snapshot.originDomain,'a-p35cg2kk6bh3.origins.test');
  const claim=(await pg.query<any>(`select amux.claim_app_undeploy($1) as op`,[op.id])).rows[0].op;
  const steps=Object.fromEntries(['httpTrigger','originDomain','function','artifact','oauthClient'].map(k=>[k,{status:'succeeded'}]));
  await pg.query(`select amux.finish_app_undeploy($1,$2,$3)`,[op.id,claim.lease_owner,steps]);
  const row=(await pg.query<any>('select * from amux.apps')).rows[0];
  assert.equal(row.fc_status,'uninstalled');assert.equal(row.function_naming_mode,'app_code');assert.equal(row.fc_function_name,'a-p35cg2kk6bh3');
 }finally{await pg.close();}
});

// lifecycleRpc over the real SQL: each 55000 the function raises reaches the
// client as what it is, not all of them as "another operation is active".
const rpcClient = (pg: PGlite) => ({
 async rpc(name: string, args: Record<string, unknown>) {
  try {
   const r = await pg.query<any>(`select amux.${name}($1,$2,$3) as out`, [args.p_app_id, args.p_kind, args.p_token ?? null]);
   return { data: r.rows[0].out, error: null };
  } catch (e: any) { return { data: null, error: { code: e.code, message: e.message } }; }
 },
});
test('undeploying a never-deployed app says so, not that an operation is active', async()=>{
 const pg=await db(); try {
 await pg.query(`update amux.apps set fc_status=null,fc_endpoint=null,fc_function_name=null,deploy_token=null where id=$1`,[app]);
 await assert.rejects(lifecycleRpc(rpcClient(pg),'begin_app_lifecycle',{p_app_id:app,p_kind:'undeploy',p_token:null}),
  (e:any)=>e.statusCode===409 && e.code==='app_not_deployed');
 } finally {await pg.close();}
});
test('a deploy whose token no longer owns the app is told so', async()=>{
 const pg=await db(); try {
 await assert.rejects(lifecycleRpc(rpcClient(pg),'begin_app_lifecycle',{p_app_id:app,p_kind:'deploy',p_token:'stale'}),
  (e:any)=>e.statusCode===409 && e.code==='deploy_token_mismatch');
 } finally {await pg.close();}
});
test('a real conflict is still lifecycle_conflict', async()=>{
 const pg=await db(); try {
 await pg.query(`select amux.begin_app_lifecycle($1,'deploy','preflight')`,[app]);
 await assert.rejects(lifecycleRpc(rpcClient(pg),'begin_app_lifecycle',{p_app_id:app,p_kind:'undeploy',p_token:null}),
  (e:any)=>e.statusCode===409 && e.code==='lifecycle_conflict');
 } finally {await pg.close();}
});
