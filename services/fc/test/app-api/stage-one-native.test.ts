import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import postgres from 'postgres';
const exec=promisify(execFile),bin=process.env.STAGE_ONE_PG_BIN??'/opt/homebrew/opt/postgresql@17/bin';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const E=id(101),A=id(11),B=id(12),U=id(201),V=id(202),R=id(301);
const fixture=async(name:string)=>readFile(new URL(`../fixtures/app-api-stage-one/${name}.sql`,import.meta.url),'utf8');
const migration=async(name:string)=>readFile(new URL(`../../../supabase/migrations/${name}.sql`,import.meta.url),'utf8');
// Opt in: isolated temporary PG17, Unix socket only, never a system service/live DB.
test('native PG17 authorization revoke fences and optimistic/idempotent concurrency',{skip:process.env.STAGE_ONE_NATIVE_PG!=='1',timeout:60000},async context=>{
 const historicalPath='services/supabase/migrations/20261126100000_app_platform_p2_switch.sql';
 const historical=await migration('20261126100000_app_platform_p2_switch');
 const startMarker='create or replace function amux.caller_app_access',endMarker='-- ── 2)';
 const start=historical.indexOf(startMarker),end=historical.indexOf(endMarker);
 assert.ok(start>=0,`${historicalPath}: missing start marker ${JSON.stringify(startMarker)}`);
 assert.ok(end>=0,`${historicalPath}: missing end marker ${JSON.stringify(endMarker)}`);
 assert.equal(historical.lastIndexOf(startMarker),start,`${historicalPath}: duplicate start marker ${JSON.stringify(startMarker)}`);
 assert.equal(historical.lastIndexOf(endMarker),end,`${historicalPath}: duplicate end marker ${JSON.stringify(endMarker)}`);
 assert.ok(end>start,`${historicalPath}: end marker ${JSON.stringify(endMarker)} must follow start marker ${JSON.stringify(startMarker)}`);
 const original=historical.slice(start+startMarker.length,end);
 const dir=await mkdtemp('/tmp/teamclu-stage-one-pg-');let started=false;
 const options={host:dir,port:55439,database:'postgres',username:process.env.USER,max:1,onnotice:()=>{}};
 const db=postgres(options),other=postgres(options),monitor=postgres(options);
 const payload={method:'GET',path:'/internal/api/v1/items',callerAppIds:[A],enabled:true};
 const put=(sql:typeof db,version=0,key='one',who=V)=>sql.unsafe('select amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6::text::jsonb,$7) v',[who,E,B,R,version,JSON.stringify(payload),key]);
 async function waiting(){
  for(let n=0;n<200;n++){
   if((await monitor`select 1 from pg_stat_activity where datname='postgres' and wait_event_type='Lock' and pid<>pg_backend_pid()`).length)return;
   await new Promise(resolve=>setTimeout(resolve,10));
  }throw Error('expected independently observed lock wait');
 }
 try{
 await exec(`${bin}/initdb`,['-D',`${dir}/data`,'-A','trust','--no-locale']);
 await exec(`${bin}/pg_ctl`,['-D',`${dir}/data`,'-l',`${dir}/server.log`,'-o',`-h '' -k ${dir} -p 55439`,'-w','start']);started=true;
 await db.unsafe(await fixture('current-schema'));await db.unsafe(await fixture('authorization-schema'));
 await db.unsafe(await migration('20261005000000_app_undeploy_lifecycle'));
 await db.unsafe(await migration('20261125200000_app_platform_p2_expand'));
 await db.unsafe('create or replace function amux.caller_app_access'+original);
 await db.unsafe(await migration('20261223080000_app_api_stage_one_foundations'));
 // Actual RED: before the additive migration the RPC does not exist.
 await assert.rejects(put(db), (e:any)=>e.code==='42883');
 await db.unsafe(await migration('20261223090000_app_api_stage_one'));
 await db`insert into amux.app_api_environments(id,name) values (${E},'native')`;
 await db`insert into amux.app_grants(app_id,principal_user_id,level) values (${B},${V},'admin')`;
 // RPC obtains permission evidence first: revocation must wait for commit.
 await db.unsafe('begin');await put(db);
 let revoked=false;const revoke=other`delete from amux.app_grants where app_id=${B} and principal_user_id=${V}`.then(()=>{revoked=true;});
 await waiting();assert.equal(revoked,false);await db.unsafe('commit');await revoke;
 await assert.rejects(put(db), (e:any)=>e.code==='PT403');
 // Revocation first: lock-waiting fresh recheck must deny with zero side effects.
 await db`insert into amux.app_grants(app_id,principal_user_id,level) values (${B},${V},'admin')`;
 await other.unsafe('begin');await other`update amux.app_grants set level='read' where app_id=${B} and principal_user_id=${V}`;
 const before=await db`select generation from amux.app_api_environments`;
 const denied=assert.rejects(put(db,1,'revocation-first'),(e:any)=>e.code==='PT403');
 await waiting();await other.unsafe('commit');await denied;
 assert.deepEqual(await db`select generation from amux.app_api_environments`,before);
 // Same expected version: exactly one update succeeds.
 await db`update amux.app_grants set level='admin' where app_id=${B} and principal_user_id=${V}`;
 await db.unsafe('begin');await put(db,1,'version-first');
 const conflict=assert.rejects(put(other,1,'version-second'),(e:any)=>e.code==='PT409');
 await waiting();await db.unsafe('commit');await conflict;
 // Concurrent identical replay has exactly one generation/job/audit increment.
 await db.unsafe('begin');const first=await put(db,2,'retry');const replay=Promise.resolve(put(other,2,'retry'));
 await waiting();await db.unsafe('commit');assert.deepEqual(await replay,first);
 // Actor deletion is another permission fence, independent of direct grant.
 await db.unsafe('begin');await put(db,3,'actor-lock');
 const actorDelete=other`delete from amux.actors where user_id=${V}`.then(()=>{});
 await waiting();await db.unsafe('commit');await actorDelete;
 await assert.rejects(put(db,4,'actor-revoked'),(e:any)=>e.code==='PT403');
 // One-hop delegation also locks the canonical witness through commit.
 await db`insert into amux.actors(team_id,user_id) values (${id(1)},${V})`;
 await db`delete from amux.app_grants where principal_user_id=${V}`;
 await db`insert into amux.app_delegations(delegate_user_id,principal_user_id) values (${V},${U})`;
 await db.unsafe('begin');await put(db,4,'delegate-lock');
 const delegationDelete=other`delete from amux.app_delegations where delegate_user_id=${V}`.then(()=>{});
 await waiting();await db.unsafe('commit');await delegationDelete;
 await assert.rejects(put(db,5,'delegation-revoked'),(e:any)=>e.code==='PT403');
 // Team/org witness changes must also wait for the authorization transaction.
 await db.unsafe('begin');await put(db,5,'team-lock',U);
 const teamChange=other`update amux.teams set oid=${id(2)} where id=${id(1)}`.then(()=>{});
 await waiting();await db.unsafe('commit');await teamChange;
 await assert.rejects(put(db,6,'team-revoked',U),(e:any)=>e.code==='PT403');
 await db`update amux.teams set oid=${id(1)} where id=${id(1)}`;
 // App lifecycle writers and authorization writers agree on App-before-env order.
 await db.unsafe('begin');await put(db,6,'lifecycle-lock',U);
 const undeploy=other`update amux.apps set fc_status='uninstalled',fc_endpoint=null where id=${A}`.then(()=>{});
 await waiting();await db.unsafe('commit');await undeploy;
 assert.equal((await db`select enabled from amux.app_api_stage_one_routes`)[0].enabled,false);
 assert.equal((await db`select count(*)::int n from amux.app_api_jobs`)[0].n,8);
 assert.equal((await db`select count(*)::int n from amux.app_api_jobs where state='queued' and generation=8`)[0].n,1);
 await context.test('publisher snapshot serializes with the environment and stale leases cannot publish', async () => {
  await db.unsafe(await migration('20261223091000_app_api_stage_one_fencing'));
  await db`update amux.apps set fc_status='live',fc_endpoint='https://fixture.invalid' where id=${A}`;
  await db`select amux.app_api_ensure_caller(${E},${A},'native-caller','exact-kind-ciphertext')`;
  await db`select amux.app_api_ack_caller_deploy(${E},${A},1,'deploy-1')`;
  await db`insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem,deployed_revision,deployed_app_revision)
    values (${E},${id(1)},${B},${B + '-v1'},'-----BEGIN PUBLIC KEY----- test',1,'deploy-1')`;
  const [{version}] = await db`select version from amux.app_api_stage_one_routes where id=${R}`;
  await put(db,version,'publisher-ready',U);

  await db.unsafe('begin');
  const [job] = await db`select * from amux.app_api_stage_one_publisher_claim(${E},'native-1',60)`;
  const competingClaim = other`select * from amux.app_api_stage_one_publisher_claim(${E},'native-2',60)`.then(rows => rows.length);
  await waiting();
  await db.unsafe('commit');
  assert.equal(await competingClaim,0);

  const snapshot = (sql: typeof db, lease = job) =>
    sql`select amux.app_api_stage_one_publisher_snapshot(${E},${lease.id},${lease.generation},${lease.lease_token}) result`;
  assert.equal((await snapshot(db))[0].result.routes.length,1);
  const pin = async (lease: typeof job) =>
    (await db`select amux.app_api_stage_one_publisher_prepare(${E},${lease.id},${lease.generation},${lease.lease_token},${'a'.repeat(64)}) ok`)[0].ok;
  await other`update amux.app_api_signing_keys set deployed_app_revision='stale' where app_id=${B}`;
  assert.equal(await pin(job),false);
  const [keyWithdrawal] = await db`select * from amux.app_api_stage_one_publisher_claim(${E},'native-1',60)`;
  assert.deepEqual((await snapshot(db,keyWithdrawal))[0].result,{ routes: [], callers: [] });
  await other`update amux.app_api_signing_keys set deployed_app_revision='deploy-1' where app_id=${B}`;
  const [restored] = await db`select * from amux.app_api_stage_one_publisher_claim(${E},'native-1',60)`;
  assert.equal((await snapshot(db,restored))[0].result.routes.length,1);
  assert.equal(await pin(restored),true);

  await other.unsafe('begin');
  await other`update amux.apps set fc_status='uninstalled',fc_endpoint=null where id=${A}`;
  const blockedSnapshot = snapshot(db,restored).then(rows => rows[0].result);
  await waiting();
  await other.unsafe('commit');
  assert.equal(await blockedSnapshot,null);
  assert.equal(await pin(restored),false);
  const [replacement] = await db`select * from amux.app_api_stage_one_publisher_claim(${E},'native-1',60)`;
  assert.deepEqual((await snapshot(db,replacement))[0].result,{ routes: [], callers: [] });
 });
 }finally{
 await Promise.allSettled([db.unsafe('rollback'),other.unsafe('rollback')]);
 await Promise.all([db.end({timeout:1}),other.end({timeout:1}),monitor.end({timeout:1})]);
 if(started)await exec(`${bin}/pg_ctl`,['-D',`${dir}/data`,'-m','immediate','-w','stop']);
 await rm(dir,{recursive:true,force:true});
 }
});
