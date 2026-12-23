import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { makeCallerCredentials } from '../../src/lib/app-api/caller-credentials.js';
import { makeRuntimeJobs } from '../../src/lib/app-api/runtime-jobs.js';
import type { CallerRow, JobLease } from '../../src/lib/app-api/runtime-types.js';
const E='00000000-0000-4000-8000-000000000101', A='00000000-0000-4000-8000-000000000011';
test('core wrappers execute reviewed real SQL named signatures, preserve sealed retry, ACK and supersession',async()=>{
 const db=new PGlite();
 try {
 await db.exec(await readFile(new URL('../fixtures/app-api-stage-one/current-schema.sql',import.meta.url),'utf8'));
 await db.exec(await readFile(new URL('../../../supabase/migrations/20261223080000_app_api_stage_one_foundations.sql',import.meta.url),'utf8'));
 await db.exec(`insert into amux.app_api_environments(id,name) values ('${E}','integration');set role service_role`);
 const rpc=async(name:string,args:Record<string,unknown>)=>{
  assert.match(name,/^app_api_[a-z_]+$/);const names=Object.keys(args);for(const n of names)assert.match(n,/^p_[a-z_]+$/);
  const rows=(await db.query<Record<string,any>>(`select * from amux.${name}(${names.map((n,i)=>`${n} => $${i+1}`).join(',')})`,Object.values(args))).rows;
  if(name==='app_api_claim')return rows;
  if(['app_api_lease_valid','app_api_renew','app_api_finish'].includes(name))return rows[0][name];
  return rows[0];
 };
 let admin=true,receipt=false;
 const creds=makeCallerCredentials(E,{
  rpc,assertAppAdmin:async()=>{if(!admin)throw Error('admin denied');},assertDeploymentReceipt:async(_app,_revision,sha)=>{if(!receipt||sha!=='deploy-1')throw Error('receipt denied');},
  readCaller:async(environment,app)=>(await db.query<CallerRow>('select * from amux.app_api_callers where environment_id=$1 and app_id=$2',[environment,app])).rows[0]??null,
  readCiphertext:async(app,kind)=>(await db.query<{ciphertext:string}>('select ciphertext from amux.app_secrets where app_id=$1 and kind=$2',[app,kind])).rows[0]?.ciphertext??null,
 },{APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,9).toString('base64')});
 const identity={environmentId:E,serviceId:'integration'};
 const first=await creds.ensure(A,'one'),env1=await creds.readEnv(identity,A);await creds.ensure(A,'two');
 assert.deepEqual(await creds.readEnv(identity,A),env1);assert.match(env1.env.TEAMCLU_INTERNAL_API_USERNAME,/^app-[0-9a-f-]{36}$/);assert.equal(first.revision,1);
 await assert.rejects(creds.ackDeployment(A,1,'deploy-1'),/receipt/);receipt=true;assert.equal((await creds.ackDeployment(A,1,'deploy-1')).deployedRevision,1);
 admin=false;await assert.rejects(creds.ensure(A,'three'),/admin/);
 const jobs=makeRuntimeJobs(E,rpc);await jobs.enqueue(identity,A,'job1');const job=(await jobs.claim(identity,'boot-1',60))!;
 const lease:JobLease={id:job.id,generation:job.generation,lease_token:job.lease_token!};
 assert.equal(await jobs.valid(identity,lease),true);assert.equal(await jobs.renew(identity,lease,60),true);
 await jobs.enqueue(identity,A,'job2');assert.equal(await jobs.finish(identity,lease,{success:true,snapshotHash:'a'.repeat(64)}),false);
 const next=(await jobs.claim(identity,'boot-1',60))!;
 assert.equal(await jobs.finish(identity,{id:next.id,generation:next.generation,lease_token:next.lease_token!},{success:false,errorCode:'READBACK_FAILED'}),true);
 assert.equal((await db.query<{applied_generation:number}>('select applied_generation from amux.app_api_environments')).rows[0].applied_generation,0);
 } finally {await db.close();}
});
