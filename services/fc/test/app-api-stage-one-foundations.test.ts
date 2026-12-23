import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
const env = '00000000-0000-4000-8000-000000000101';
const env2 = '00000000-0000-4000-8000-000000000102';
const app = '00000000-0000-4000-8000-000000000011';
const otherApp = '00000000-0000-4000-8000-000000000021';
async function setup() {
 const db = new PGlite();
 await db.exec(await readFile(new URL('./fixtures/app-api-stage-one/current-schema.sql',import.meta.url),'utf8'));
 try { await db.exec(await readFile(new URL('../../supabase/migrations/20261223080000_app_api_stage_one_foundations.sql',import.meta.url),'utf8')); } catch(error) {await db.close(); throw error;}
 await db.exec(`insert into amux.app_api_environments(id,team_id,name) values ('${env}','00000000-0000-4000-8000-000000000001','dev'),('${env2}','00000000-0000-4000-8000-000000000001','prod'); set role service_role`);
 return db;
}
async function row(db:PGlite,sql:string,params:unknown[]=[]):Promise<Record<string,any>> {return (await db.query<Record<string,any>>(sql,params)).rows[0];}
async function caller(db:PGlite,e=env,a=app,k='mint',cipher='sealed-candidate') {return row(db,'select * from amux.app_api_ensure_caller($1,$2,$3,$4)',[e,a,k,cipher]);}
async function enqueue(db:PGlite,k='publish',e=env,a=app) {return row(db,'select * from amux.app_api_enqueue($1,$2,$3)',[e,a,k]);}
async function claim(db:PGlite,e=env) {return row(db,'select * from amux.app_api_claim($1,$2,$3)',[e,'publisher-1',60]);}
test('current schema upgrade: RLS, service-only RPCs and unchanged app_code',async()=>{
 const db=await setup(); try {
 assert.equal((await row(db,`select count(*)::int as n from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='amux' and relname like 'app_api_%' and relkind='r' and relrowsecurity`)).n,7);
 for (const role of ['anon','authenticated']) {
  await db.exec(`reset role; set role ${role}`);
  await assert.rejects(caller(db),/permission denied/);
  await assert.rejects(db.exec('select * from amux.app_api_callers'),/permission denied/);
  await assert.rejects(db.exec('select * from amux.app_secrets'),/permission denied/);
 }
 await db.exec('reset role');
 assert.equal((await row(db,`select app_code from amux.apps where id='${app}'`)).app_code,'a-0123456789ab');
 assert.equal((await row(db,`select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='amux' and proname like 'app_api_%' and (has_function_privilege('authenticated',p.oid,'execute') or has_function_privilege('anon',p.oid,'execute'))`)).n,0);
 } finally {await db.close();}
});
test('caller retries preserve ciphertext; scope and idempotency payload are enforced',async()=>{
 const db=await setup(); try {
 const first=await caller(db); assert.equal(first.secret_kind,`app_api_caller:${env}:${app}:v1`); assert.equal(first.credential_revision,1); assert.ok(!('ciphertext' in first));
 assert.deepEqual(await caller(db,env,app,'mint','different-cipher'),first);
 assert.deepEqual(await caller(db,env,app,'retry','third-cipher'),first);
 assert.equal((await row(db,'select ciphertext from amux.app_secrets where app_id=$1 and kind=$2',[app,first.secret_kind])).ciphertext,'sealed-candidate');
 await assert.rejects(caller(db,env,'00000000-0000-4000-8000-000000000012','mint'),/idempotency payload mismatch/);
 await assert.rejects(caller(db,env,otherApp),/app scope mismatch/);
 const second=await caller(db,env2); assert.notEqual(second.secret_kind,first.secret_kind);
 assert.equal((await row(db,'select count(*)::int n from amux.app_secrets')).n,2);
 const audits=JSON.stringify((await db.query('select * from amux.app_api_audit_events')).rows);
 assert.ok(!audits.includes('sealed-candidate')); assert.ok(!audits.includes('different-cipher'));
 } finally {await db.close();}
});
test('deployment ACK checks exact revision; undeploy invalidates readiness, leases and deletion cascades',async()=>{
 const db=await setup(); try {
 await caller(db);
 await assert.rejects(row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,2,'deploy-1']),/revision mismatch/);
 await assert.rejects(row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'wrong']),/deployment mismatch/);
 assert.equal((await row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'deploy-1'])).deployed_revision,1);
 await enqueue(db); const lease=await claim(db);
 await db.exec(`reset role; update amux.apps set fc_status='uninstalling',fc_endpoint=null where id='${app}'; set role service_role`);
 assert.equal((await row(db,'select deployed_revision from amux.app_api_callers')).deployed_revision,null);
 assert.equal((await row(db,'select amux.app_api_lease_valid($1,$2,$3,$4) valid',[env,lease.id,lease.generation,lease.lease_token])).valid,false);
 await assert.rejects(row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'deploy-1']),/deployment mismatch/);
 await db.exec(`reset role; delete from amux.apps where id='${app}'`);
 for(const table of ['app_api_callers','app_api_jobs','app_api_idempotency','app_secrets']) assert.equal((await row(db,`select count(*)::int n from amux.${table}`)).n,0);
 } finally {await db.close();}
});
test('generation and lease fencing reject late renew/complete/fail and cross-environment ACK',async()=>{
 const db=await setup(); try {
 const job=await enqueue(db); assert.equal(job.generation,1); assert.deepEqual(await enqueue(db),job);
 const leased=await claim(db); assert.ok(leased.lease_token);
 assert.equal(await claim(db),undefined);
 for(const e of [env2]) assert.equal((await row(db,'select amux.app_api_lease_valid($1,$2,$3,$4) valid',[e,leased.id,1,leased.lease_token])).valid,false);
 const args=[env,leased.id,1,leased.lease_token];
 assert.equal((await row(db,'select amux.app_api_renew($1,$2,$3,$4,$5) ok',[...args,60])).ok,true);
 await enqueue(db,'newer');
 assert.equal((await row(db,'select amux.app_api_renew($1,$2,$3,$4,$5) ok',[...args,60])).ok,false);
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[...args,true,'a'.repeat(64),null])).ok,false);
 const current=await claim(db); const currentArgs=[env,current.id,current.generation,current.lease_token];
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[...currentArgs,true,'a'.repeat(64),null])).ok,true);
 assert.equal((await row(db,'select applied_generation from amux.app_api_environments where id=$1',[env])).applied_generation,2);
 assert.equal((await row(db,'select count(*)::int n from amux.app_api_gateway_releases')).n,1);
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[...currentArgs,false,null,'LATE'])).ok,false);
 } finally {await db.close();}
});
test('expired lease is reclaimable with a new token; failure never acknowledges generation',async()=>{
 const db=await setup(); try {
 await enqueue(db); const old=await claim(db);
 await db.exec(`reset role; update amux.app_api_jobs set lease_until=clock_timestamp()-interval '1 second'; set role service_role`);
 const next=await claim(db); assert.notEqual(next.lease_token,old.lease_token);
 assert.equal((await row(db,'select amux.app_api_renew($1,$2,$3,$4,$5) ok',[env,old.id,old.generation,old.lease_token,60])).ok,false);
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[env,next.id,next.generation,next.lease_token,false,null,'PUBLISH_FAILED'])).ok,true);
 assert.equal((await row(db,'select applied_generation from amux.app_api_environments where id=$1',[env])).applied_generation,0);
 } finally {await db.close();}
});

test('composite FKs, no raw service job mutation, invalid completion rollback, scoped ACK',async()=>{
 const db=await setup(); try {
 await assert.rejects(enqueue(db,'cross',env,otherApp),/app scope mismatch/);
 await assert.rejects(db.exec(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values ('${env}','00000000-0000-4000-8000-000000000001','${otherApp}','key','-----BEGIN PUBLIC KEY-----fixture')`),/foreign key/);
 await assert.rejects(db.exec('update amux.app_api_jobs set generation=100'),/permission denied/);
 const job=await enqueue(db);
 await assert.rejects(enqueue(db,'publish',env,'00000000-0000-4000-8000-000000000012'),/idempotency payload mismatch/);
 const lease=await claim(db);
 const args=[env,job.id,job.generation,lease.lease_token];
 await assert.rejects(row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7)',[...args,true,'bad-hash',null]),/invalid completion/);
 assert.equal((await row(db,'select amux.app_api_lease_valid($1,$2,$3,$4) valid',args)).valid,true);
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[env2,...args.slice(1),true,'b'.repeat(64),null])).ok,false);
 assert.equal((await row(db,'select amux.app_api_renew($1,$2,$3,$4,$5) ok',[env2,...args.slice(1),60])).ok,false);
 await assert.rejects(caller(db,env,app,''),/check constraint/);
 assert.equal((await row(db,'select count(*)::int n from amux.app_secrets')).n,0,'failed transaction does not orphan ciphertext');
 } finally {await db.close();}
});
test('git deployment BEFORE trigger invalidates ACK without explicit deployed_revision SET',async()=>{
 const db=await setup(); try {
 await caller(db);
 await row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'deploy-1']);
 await db.exec(`reset role; update amux.apps set git_commit_sha='deploy-2' where id='${app}'; set role service_role`);
 assert.equal((await row(db,'select deployed_revision from amux.app_api_callers')).deployed_revision,null);
 assert.equal((await row(db,'select generation from amux.app_api_environments where id=$1',[env])).generation,1);
 await assert.rejects(row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'deploy-1']),/deployment mismatch/);
 } finally {await db.close();}
});
