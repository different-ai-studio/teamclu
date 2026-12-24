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
 await db.exec(`insert into amux.app_api_environments(id,name) values ('${env}','dev'),('${env2}','prod'); set role service_role`);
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
 await assert.rejects(caller(db,env,'00000000-0000-4000-8000-000000000999'),/app scope mismatch/);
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
 assert.equal((await row(db,"select generation from amux.app_api_audit_events where event_code='APP_INVALIDATED'")).generation,2);
 await assert.rejects(row(db,'select * from amux.app_api_ack_caller_deploy($1,$2,$3,$4)',[env,app,1,'deploy-1']),/deployment mismatch/);
 await db.exec(`reset role; delete from amux.apps where id='${app}'`);
 for(const table of ['app_api_callers','app_api_idempotency','app_secrets']) assert.equal((await row(db,`select count(*)::int n from amux.${table}`)).n,0);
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
 await assert.rejects(enqueue(db,'unknown-app',env,'00000000-0000-4000-8000-000000000999'),/app scope mismatch/);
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

test('shared gateway deployment holds two teams under one generation and lease fence',async()=>{
 const db=await setup(); try {
 const first=await caller(db,env,app,'team-one');
 const second=await caller(db,env,otherApp,'team-two');
 assert.notEqual(first.team_id,second.team_id);
 assert.equal(first.environment_id,second.environment_id);
 await db.exec(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values ('${env}','${first.team_id}','${app}','team-one','-----BEGIN PUBLIC KEY-----one'),('${env}','${second.team_id}','${otherApp}','team-two','-----BEGIN PUBLIC KEY-----two')`);
 assert.equal((await row(db,'select count(*)::int n from amux.app_api_signing_keys where environment_id=$1',[env])).n,2);
 const job1=await enqueue(db,'team-one',env,app); const lease1=await claim(db);
 const job2=await enqueue(db,'team-two',env,otherApp);
 assert.equal(job1.generation,1); assert.equal(job2.generation,2);
 assert.notEqual(job1.team_id,job2.team_id);
 assert.equal((await row(db,'select count(*)::int n from amux.app_api_callers where environment_id=$1',[env])).n,2);
 assert.equal((await row(db,'select amux.app_api_lease_valid($1,$2,$3,$4) valid',[env,lease1.id,lease1.generation,lease1.lease_token])).valid,false);
 assert.equal((await claim(db)).id,job2.id);
 } finally {await db.close();}
});
test('App deletion retains successful release and redacted history while invalidating authority',async()=>{
 const db=await setup(); try {
 await caller(db);
 const job=await enqueue(db); const lease=await claim(db);
 const hash='c'.repeat(64);
 assert.equal((await row(db,'select amux.app_api_finish($1,$2,$3,$4,$5,$6,$7) ok',[env,lease.id,lease.generation,lease.lease_token,true,hash,null])).ok,true);
 await enqueue(db,'pending-delete'); const pending=await claim(db);
 await db.exec(`reset role; delete from amux.apps where id='${app}'; set role service_role`);
 const saved=await row(db,'select j.app_id,j.team_id,j.generation,j.state,r.snapshot_hash,r.publisher_instance from amux.app_api_jobs j join amux.app_api_gateway_releases r on r.job_id=j.id where j.id=$1',[job.id]);
 assert.ok(saved,'success history survives deletion');
 assert.equal(saved.app_id,app); assert.equal(saved.team_id,'00000000-0000-4000-8000-000000000001');
 assert.equal(saved.generation,1); assert.equal(saved.state,'succeeded'); assert.equal(saved.snapshot_hash,hash); assert.equal(saved.publisher_instance,'publisher-1');
 assert.equal((await row(db,'select amux.app_api_lease_valid($1,$2,$3,$4) valid',[env,pending.id,pending.generation,pending.lease_token])).valid,false);
 const superseded=await row(db,'select * from amux.app_api_jobs where id=$1',[pending.id]);
 assert.equal(superseded.state,'superseded'); assert.equal(superseded.lease_token,null);
 const event=await row(db,"select * from amux.app_api_audit_events where app_id=$1 and event_code='APP_DELETED'",[app]);
 assert.ok(event,'delete event survives deletion'); assert.equal(event.team_id,saved.team_id); assert.equal(event.generation,3);
 assert.equal((await row(db,'select count(*)::int n from amux.app_api_audit_events where app_id=$1',[app])).n,5);
 for(const table of ['app_api_callers','app_api_signing_keys','app_api_idempotency','app_secrets']) assert.equal((await row(db,`select count(*)::int n from amux.${table}`)).n,0);
 const history=JSON.stringify((await db.query('select * from amux.app_api_audit_events')).rows);
 assert.ok(!history.includes('sealed-candidate')); assert.ok(!history.includes('ciphertext'));
 } finally {await db.close();}
});
test('v1 key identity and public material cannot change while retaining deployment ACK',async()=>{
 const db=await setup(); try {
 await db.exec(`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values ('${env}','00000000-0000-4000-8000-000000000001','${app}','key-v1','-----BEGIN PUBLIC KEY-----fixture-one'); update amux.app_api_signing_keys set deployed_revision=1,deployed_app_revision='deploy-1' where app_id='${app}'`);
 await assert.rejects(db.exec(`update amux.app_api_signing_keys set public_key_pem='-----BEGIN PUBLIC KEY-----fixture-two' where app_id='${app}'`),/permission denied|immutable/);
 await assert.rejects(db.exec(`update amux.app_api_signing_keys set key_id='changed' where app_id='${app}'`),/permission denied|immutable/);
 await db.exec('reset role');
 await assert.rejects(db.exec(`update amux.app_api_signing_keys set public_key_pem='-----BEGIN PUBLIC KEY-----fixture-two' where app_id='${app}'`),/immutable/);
 await assert.rejects(db.exec(`update amux.app_api_signing_keys set key_id='changed' where app_id='${app}'`),/immutable/);
 const key=await row(db,'select * from amux.app_api_signing_keys where app_id=$1',[app]);
 assert.equal(key.key_id,'key-v1'); assert.equal(key.public_key_pem,'-----BEGIN PUBLIC KEY-----fixture-one');
 assert.equal(key.deployed_revision,1); assert.equal(key.deployed_app_revision,'deploy-1');
 } finally {await db.close();}
});
