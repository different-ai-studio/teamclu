import { legacyCallerMode } from './caller-mode-fixture.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import { readStageOneManagementConfig } from '../../src/lib/app-api/stage-one.js';
import { createApp } from '../../src/app.js';
import { makeStageOneManagementRepo } from '../../src/lib/supabase-repo/app-api-stage-one.js';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const E=id(101), A=id(11), B=id(12), U=id(201), V=id(202), R=id(301);
const migration=new URL('../../../supabase/migrations/20261223090000_app_api_stage_one.sql',import.meta.url);
const historicalPath='services/supabase/migrations/20261126100000_app_platform_p2_switch.sql';
const historical=await readFile(new URL('../../../supabase/migrations/20261126100000_app_platform_p2_switch.sql',import.meta.url),'utf8');
const startMarker='create or replace function amux.caller_app_access',endMarker='-- ── 2)';
const start=historical.indexOf(startMarker),end=historical.indexOf(endMarker);
assert.ok(start>=0,`${historicalPath}: missing start marker ${JSON.stringify(startMarker)}`);
assert.ok(end>=0,`${historicalPath}: missing end marker ${JSON.stringify(endMarker)}`);
assert.equal(historical.lastIndexOf(startMarker),start,`${historicalPath}: duplicate start marker ${JSON.stringify(startMarker)}`);
assert.equal(historical.lastIndexOf(endMarker),end,`${historicalPath}: duplicate end marker ${JSON.stringify(endMarker)}`);
assert.ok(end>start,`${historicalPath}: end marker ${JSON.stringify(endMarker)} must follow start marker ${JSON.stringify(startMarker)}`);
const original=historical.slice(start+startMarker.length,end);
async function setup(before?: (db:PGlite)=>Promise<void>){
 const db=new PGlite();
 await db.exec(await readFile(new URL('../fixtures/app-api-stage-one/current-schema.sql',import.meta.url),'utf8'));
 await db.exec(await readFile(new URL('../fixtures/app-api-stage-one/authorization-schema.sql',import.meta.url),'utf8'));
 await db.exec(await readFile(new URL('../../../supabase/migrations/20261005000000_app_undeploy_lifecycle.sql',import.meta.url),'utf8'));
 await db.exec(await readFile(new URL('../../../supabase/migrations/20261125200000_app_platform_p2_expand.sql',import.meta.url),'utf8'));
 await db.exec('create or replace function amux.caller_app_access'+original);
 await db.exec(await readFile(new URL('../../../supabase/migrations/20261223080000_app_api_stage_one_foundations.sql',import.meta.url),'utf8'));
 await db.exec(`insert into amux.app_api_environments(id,name) values ('${E}','test')`);
 if(before)await before(db);
 await db.exec(await readFile(migration,'utf8'));
 return db;
}
const input=(over:Record<string,unknown>={})=>({method:'GET',path:'/internal/api/v1/items',callerAppIds:[A],enabled:true,...over});
async function put(db:PGlite,who=U,version=0,key='one',value=input(),route=R){
 return (await db.query<{v:any}>('select amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6,$7) v',[who,E,B,route,version,value,key])).rows[0].v;
}
async function denied(db:PGlite,code:string,action:()=>Promise<unknown>){
 const before=(await db.query('select (select generation from amux.app_api_environments) generation,(select count(*) from amux.app_api_jobs) jobs,(select count(*) from amux.app_api_audit_events) audit,(select count(*) from amux.app_api_stage_one_routes) routes,(select count(*) from amux.app_api_stage_one_route_callers) callers,(select count(*) from amux.app_api_stage_one_idempotency) receipts,(select count(*) from amux.app_secrets) secrets')).rows;
 await assert.rejects(action,(e:any)=>e.code===code);
 assert.deepEqual((await db.query('select (select generation from amux.app_api_environments) generation,(select count(*) from amux.app_api_jobs) jobs,(select count(*) from amux.app_api_audit_events) audit,(select count(*) from amux.app_api_stage_one_routes) routes,(select count(*) from amux.app_api_stage_one_route_callers) callers,(select count(*) from amux.app_api_stage_one_idempotency) receipts,(select count(*) from amux.app_secrets) secrets')).rows,before);
}
test('stage_one_requires_current_provider_admin and rejects revoked idempotent retry',async()=>{
 const db=await setup();try{
 await denied(db,'PT403',()=>put(db,V));
 const row=await put(db);assert.equal(row.state,'pending');assert.equal(row.appliedGeneration,null);
 assert.deepEqual(row.callerAppIds,[A]);assert.deepEqual(await put(db),row);
 await db.exec(`update amux.teams set oid='${id(2)}' where id='${id(1)}'`);
 await denied(db,'PT403',()=>put(db));
 }finally{await db.close();}
});
test('stage_one_rejects_cross_team; strict literal input and immutable identity',async()=>{
 const db=await setup();try{
 await denied(db,'PT403',()=>put(db,U,0,'cross',input({callerAppIds:[id(21)]})));
 for(const value of [input({method:'get'}),input({path:'/internal/api/v1/a/../b'}),input({path:'/internal/api/v1/a%2fb'}),input({path:'/internal/api/v1/a/'}),input({path:'/internal/api/v1/a?q=1'}),input({callerAppIds:[]}),input({extra:true}),input({enabled:'true'}),input({callerAppIds:[A,A]})])await denied(db,'PT422',()=>put(db,U,0,'bad',value));
 await put(db);
 await denied(db,'PT409',()=>put(db,U,1,'identity',input({method:'HEAD'})));
 await denied(db,'PT409',()=>put(db,U,0,'one',input({enabled:false})));
 await denied(db,'PT409',()=>put(db,U,0,'stale'));
 const off=await put(db,U,1,'off',input({callerAppIds:[],enabled:false}));assert.equal(off.version,2);assert.equal(off.state,'pending');
 }finally{await db.close();}
});
test('management HTTP permissions use the verified user and the transaction App scope', async () => {
  const db = await setup();
  try {
    await db.query("insert into amux.app_grants(app_id,principal_user_id,level) values ($1,$2,'read')", [B, V]);
    const otherTeamApp = id(21);
    const identities = new Map([['owner', U], ['teammate', V]]);
    const operations: string[] = [];
    const app = (allowedApps: string[]) => createApp({
      stageOneManagement: { environmentId: E, appAllowlist: new Set(allowedApps) },
      createAuthRepository: () => ({}),
      createRepository: ({ accessToken }) => makeStageOneManagementRepo({
        getCurrentUser: async () => {
          const userId = identities.get(accessToken ?? '');
          return { data: { user: userId ? { id: userId } : null } };
        },
        serviceRoleClient: async () => ({ from: legacyCallerMode,
          async rpc(name: string, args: Record<string, unknown>) {
            operations.push(name);
            try {
              const params = [args.p_caller_user_id, args.p_environment_id, args.p_target_app_id];
              let statement = 'select amux.app_api_stage_one_list_routes($1,$3,$2) as value';
              if (name === 'app_api_stage_one_put_route') {
                statement = 'select amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6,$7,$8) as value';
                params.push(args.p_route_id, args.p_expected_version, args.p_input, args.p_idempotency_key, args.p_app_allowlist);
              } else {
                assert.equal(name, 'app_api_stage_one_list_routes');
              }
              const data = await db.transaction(async (tx) => {
                await tx.exec('set local role service_role');
                return (await tx.query<{ value: unknown }>(statement, params)).rows[0].value;
              });
              return { data, error: null };
            } catch (error) {
              return { data: null, error };
            }
          },
        }),
      }),
    });
    const scoped = app([A, B]);
    const routeCollection = (target: string) => `/v1/apps/${target}/internal-api/routes`;
    const list = (token?: string, target = B) => scoped.request(`${routeCollection(target)}?environmentId=${E}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const writeRoute = (client: ReturnType<typeof app>, token: string, callerId = A) => client.request(`${routeCollection(B)}/${R}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': 'management-http' },
      body: JSON.stringify({ ...input({ callerAppIds: [callerId] }), environmentId: E, expectedVersion: 0 }),
    });

    assert.equal((await list()).status, 401);
    assert.equal((await list('unverified')).status, 401);
    assert.equal((await list('owner', otherTeamApp)).status, 404);
    assert.equal((await writeRoute(scoped, 'owner', otherTeamApp)).status, 404);
    assert.deepEqual(operations, []);

    assert.equal((await list('teammate')).status, 403);
    assert.equal((await writeRoute(scoped, 'teammate')).status, 403);
    assert.equal((await writeRoute(app([A, B, otherTeamApp]), 'owner', otherTeamApp)).status, 403);
    assert.deepEqual(await (await list('owner')).json(), { items: [], nextCursor: null });

    const accepted = await writeRoute(scoped, 'owner');
    assert.equal(accepted.status, 200);
    const receipt = await accepted.json();
    assert.deepEqual(receipt, {
      id: R, targetAppId: B, ...input(), version: 1, desiredGeneration: 1,
      appliedGeneration: null, state: 'pending', riskCodes: ['publication_pending'], errorCode: null,
    });
    assert.deepEqual(await (await list('owner')).json(), { items: [receipt], nextCursor: null });

    await db.query("update amux.app_grants set level='admin' where app_id=$1 and principal_user_id=$2", [B, V]);
    assert.equal((await list('teammate')).status, 200);
    await db.query("update amux.app_grants set level='read' where app_id=$1 and principal_user_id=$2", [B, V]);
    assert.equal((await list('teammate')).status, 403);
    assert.deepEqual(await (await list('owner')).json(), { items: [receipt], nextCursor: null });
  } finally {
    await db.close();
  }
});
test('stage_one_app_delete_and_undeploy_invalidates_routes without reactivation',async()=>{
 for(const op of ['undeploy','delete']){const db=await setup();try{
 await put(db);await db.exec(op==='delete'?`delete from amux.apps where id='${A}'`:`update amux.apps set fc_status='idle',fc_endpoint=null where id='${A}'`);
 const row=(await db.query<any>('select * from amux.app_api_stage_one_routes')).rows[0];assert.equal(row.enabled,false);assert.equal(row.version,2);
 assert.equal((await db.query<any>('select generation from amux.app_api_environments')).rows[0].generation,2);
 assert.equal((await db.query<any>("select count(*)::int n from amux.app_api_jobs where state='queued'")).rows[0].n,1);
 if(op==='undeploy'){await db.exec(`update amux.apps set fc_status='live',fc_endpoint='https://fixture.invalid' where id='${A}'`);assert.equal((await db.query<any>('select enabled from amux.app_api_stage_one_routes')).rows[0].enabled,false);}
 }finally{await db.close();}}
});
test('scoped mutation preserves historical grants outside the configured App list', async () => {
  const db = await setup();
  try {
    const row = await put(db);
    const disable = input({ callerAppIds: [], enabled: false });
    const scopedPut = (allowed: string[]) => db.query(
      'select amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6,$7,$8)',
      [U, E, B, R, row.version, disable, 'qa-disable', allowed],
    );
    await denied(db, 'PT404', () => scopedPut([B]));
    await scopedPut([A, B]);
    const saved = (await db.query<{enabled: boolean, version: number}>(
      'select enabled,version from amux.app_api_stage_one_routes where id=$1', [R],
    )).rows[0];
    assert.deepEqual(saved, { enabled: false, version: 2 });
  } finally {
    await db.close();
  }
});
test('historical App access owner can read Apps without execute on the private Stage 1 helper', async () => {
  const db = await setup();
  try {
    await db.exec(`
      create role historical_app_access_owner;
      grant usage on schema amux, auth to historical_app_access_owner;
      grant select on amux.apps, amux.teams, amux.actors, amux.app_grants,
        amux.app_delegations to historical_app_access_owner;
      alter function amux.caller_app_access(uuid) owner to historical_app_access_owner;
    `);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [U]);
    const readAccess = () => db.query('select * from amux.caller_app_access($1)', [B]);
    await db.exec('set role authenticated');
    await assert.rejects(readAccess, (error: any) => error.code === '42501');
    await db.exec('reset role');

    const restore = new URL('../../../supabase/migrations/20261224140000_restore_caller_app_access_owner_boundary.sql', import.meta.url);
    await db.exec(await readFile(restore, 'utf8'));
    await db.exec('set role authenticated');
    assert.deepEqual((await readAccess()).rows, [{ level: 'admin', delegated: false, is_creator: true }]);
    await assert.rejects(
      db.query('select * from amux.app_access_for_user($1,$2)', [B, U]),
      (error: any) => error.code === '42501',
    );
    await db.exec('reset role');
    assert.equal((await put(db)).state, 'pending');
  } finally {
    await db.close();
  }
});
test('canonical authorization parity against original CTE; service boundary',async()=>{
 const db=await setup();try{
 // Compare actual original function, captured before factoring, across direct and one-hop delegated ranks.
 await db.exec(('create or replace function amux.caller_app_access'+original).replace('amux.caller_app_access(', 'amux.original_app_access('));
 for(const grant of [null,'read','write','admin'])for(const delegated of [false,true]){
 await db.exec(`delete from amux.app_grants; delete from amux.app_delegations;`);
 if(grant)await db.exec(`insert into amux.app_grants(app_id,principal_user_id,level) values ('${B}','${V}','${grant}')`);
 if(delegated)await db.exec(`insert into amux.app_delegations(delegate_user_id,principal_user_id) values ('${V}','${U}')`);
 for(const who of [U,V,id(999),null]){
 await db.query("select set_config('request.jwt.claim.sub',$1,false)",[who??'']);
 const before=(await db.query('select * from amux.original_app_access($1)',[B])).rows;
 assert.deepEqual((await db.query('select * from amux.app_access_for_user($1,$2)',[B,who])).rows,before);
 assert.deepEqual((await db.query('select * from amux.caller_app_access($1)',[B])).rows,before);
 }
 }
 for(const role of ['anon','authenticated']){await db.exec(`set role ${role}`);await assert.rejects(put(db), (e:any)=>e.code==='42501');await db.exec('reset role');}
 await db.exec('set role service_role');assert.equal((await put(db)).version,1);
 const list=(await db.query<any>('select amux.app_api_stage_one_list_routes($1,$2,$3) v',[U,B,E])).rows[0].v;assert.equal(list.length,1);
 }finally{await db.close();}
});
test('canonical projection parity: inactive member, agent disable/owner change and legacy grant revoke',async()=>{
 const db=await setup();try{
 const AG=id(204);
 const access=async(who:string,app=B)=>(await db.query<any>('select * from amux.app_access_for_user($1,$2)',[app,who])).rows;
 assert.equal((await access(AG))[0].delegated,true);
 await db.exec(`update amux.members set status='inactive' where id='${id(401)}'`);
 assert.equal((await access(U))[0].level,'admin'); // preserve existing rule, no active-human restriction
 await db.exec(`update amux.agents set status='disabled' where id='${id(404)}'`);
 assert.deepEqual(await access(AG),[]);
 await db.exec(`insert into amux.app_grants(app_id,principal_user_id,level) values ('${B}','${AG}','admin')`);
 assert.equal((await access(AG))[0].delegated,false); // disabled agent's own grant still counts
 await db.exec(`delete from amux.app_grants; update amux.agents set status='active',owner_member_id='${id(402)}' where id='${id(404)}'`);
 assert.deepEqual(await access(AG),[]);
 await db.exec(`insert into amux.app_member_access(app_id,member_id,permission_level) values ('${B}','${id(402)}','admin')`);
 assert.equal((await access(AG))[0].level,'admin');
 await db.exec(`delete from amux.app_member_access`);assert.deepEqual(await access(AG),[]);
 // Org-only visibility never makes a provider admin; other team in same org still qualifies.
 await db.exec(`insert into amux.app_grants(app_id,principal_org_id,level) values ('${B}','${id(1)}','read')`);
 assert.deepEqual(await access(V),[]);
 await db.exec(`insert into amux.teams(id,oid) values ('${id(3)}','${id(1)}'); update amux.actors set team_id='${id(3)}' where user_id='${U}'`);
 assert.equal((await access(U))[0].level,'admin');
 assert.deepEqual(await access(U,id(999)),[]);
 // Explicit-user RPC leaves both identity GUCs unchanged on success and denial.
 await db.exec(`select set_config('request.jwt.claim.sub','${V}',false); select set_config('request.jwt.claims','{"sub":"${U}"}',false)`);
 assert.deepEqual((await db.query('select * from amux.caller_app_access($1)',[B])).rows,[]);
 await put(db);
 await denied(db,'PT403',()=>put(db,V,1,'no-admin'));
 assert.equal((await db.query<any>("select current_setting('request.jwt.claim.sub') sub")).rows[0].sub,V);
 assert.equal(JSON.parse((await db.query<any>("select current_setting('request.jwt.claims') claims")).rows[0].claims).sub,U);
 }finally{await db.close();}
});
test('boundaries: exact methods, sorted receipt, max callers/routes and SQL composite FKs',async()=>{
 const db=await setup();try{
 for(const method of ['HEAD','OPTIONS'])assert.equal((await put(db,U,0,method,input({method}),method==='HEAD'?id(302):id(303))).method,method);
 assert.equal((await db.query<any>('select count(*)::int n from amux.app_api_stage_one_routes')).rows[0].n,2);
 const row=await put(db,U,0,'sorted',input({callerAppIds:[B,A]}));
 assert.deepEqual(row.callerAppIds,[A,B]);assert.deepEqual(await put(db,U,0,'sorted',input({callerAppIds:[A,B]})),row);
 await denied(db,'PT422',()=>put(db,U,0,'key',input({callerAppIds:Array(101).fill(A)})));
 await denied(db,'PT422',()=>put(db,U,0,' '.repeat(2)));
 await denied(db,'PT422',()=>put(db,U,0,'a'.repeat(201)));
 await assert.rejects(db.query('insert into amux.app_api_stage_one_route_callers values($1,$2,$3)',[R,id(1),id(21)]),(e:any)=>e.code==='23503');
 await assert.rejects(db.query('insert into amux.app_api_stage_one_route_callers values($1,$2,$3)',[R,id(2),id(21)]),(e:any)=>e.code==='23503');
 await db.exec(`insert into amux.app_api_stage_one_routes(id,environment_id,team_id,target_app_id,method,path,enabled,version,desired_generation,created_by,updated_by)
 select gen_random_uuid(),'${E}','${id(1)}','${B}','GET','/internal/api/v1/capacity/'||n,false,1,1,'${U}','${U}' from generate_series(1,997) n`);
 await denied(db,'PT422',()=>put(db,U,0,'limit',input({path:'/internal/api/v1/new'}),id(399)));
 }finally{await db.close();}
});
test('actual uninstall RPCs retain operation history and do not reactivate direct authorizations',async()=>{
 const db=await setup();try{
 await put(db);
 const start=(await db.query<any>("select amux.begin_app_lifecycle($1,'undeploy',null) op",[A])).rows[0].op;
 assert.deepEqual((await db.query<any>("select amux.begin_app_lifecycle($1,'undeploy',null) op",[A])).rows[0].op,start);
 assert.equal((await db.query<any>('select enabled from amux.app_api_stage_one_routes')).rows[0].enabled,false);
 const claim=(await db.query<any>('select amux.claim_app_undeploy($1) op',[start.id])).rows[0].op;
 const steps=Object.fromEntries(['httpTrigger','originDomain','function','artifact','oauthClient'].map(k=>[k,{status:'succeeded'}]));
 await db.query('select amux.finish_app_undeploy($1,$2,$3)',[start.id,claim.lease_owner,steps]);
 assert.equal((await db.query<any>('select status from amux.app_lifecycle_operations')).rows[0].status,'succeeded');
 assert.equal((await db.query<any>('select undeploy_operation from amux.apps where id=$1',[A])).rows[0].undeploy_operation.status,'succeeded');
 await db.exec(`update amux.apps set fc_status='live',fc_endpoint='https://fixture.invalid' where id='${A}'`);
 assert.equal((await db.query<any>('select enabled from amux.app_api_stage_one_routes')).rows[0].enabled,false);
 await db.exec(`delete from amux.apps where id='${B}'`);
 assert.equal((await db.query<any>('select count(*)::int n from amux.app_api_stage_one_routes')).rows[0].n,0);
 assert.ok((await db.query<any>('select count(*)::int n from amux.app_api_audit_events')).rows[0].n>0);
 }finally{await db.close();}
});
test('lifecycle preserves queued removals after explicit disable and after last provider deletion',async()=>{
 const db=await setup();try{
 await put(db);
 await put(db,U,1,'disable',input({enabled:false}));
 await db.exec(`update amux.apps set fc_status='uninstalled',fc_endpoint=null where id='${B}'`);
 const current=async()=> (await db.query<any>("select e.generation,j.generation job_generation,j.state from amux.app_api_environments e left join amux.app_api_jobs j on j.environment_id=e.id and j.generation=e.generation")).rows[0];
 let row=await current();assert.equal(row.state,'queued');assert.equal(row.job_generation,row.generation);
 await db.exec(`delete from amux.apps where id='${B}'`);
 row=await current();assert.equal(row.state,'queued');assert.equal(row.job_generation,row.generation);
 assert.equal((await db.query<any>('select count(*)::int n from amux.app_api_stage_one_routes')).rows[0].n,0);
 }finally{await db.close();}
});
test('additive upgrade preserves existing credentials, idempotency and job semantics',async()=>{
 let caller:any;
 const db=await setup(async db=>{
 caller=(await db.query<any>('select * from amux.app_api_ensure_caller($1,$2,$3,$4)',[E,A,'existing','sealed-existing'])).rows[0];
 await db.query('select amux.app_api_enqueue($1,$2,$3)',[E,A,'existing-job']);
 });try{
 assert.deepEqual((await db.query<any>('select * from amux.app_api_ensure_caller($1,$2,$3,$4)',[E,A,'existing','different'])).rows[0],caller);
 assert.equal((await db.query<any>('select ciphertext from amux.app_secrets')).rows[0].ciphertext,'sealed-existing');
 await db.query('select amux.app_api_enqueue($1,$2,$3)',[E,A,'existing-job']);
 assert.equal((await put(db)).desiredGeneration,2);
 const states=(await db.query<any>('select state from amux.app_api_jobs order by generation')).rows.map(r=>r.state);
 assert.deepEqual(states,['superseded','queued']);
 const audit=(await db.query<any>('select actor_user_id,route_id,route_version from amux.app_api_audit_events where route_id is not null')).rows[0];
 assert.deepEqual(audit,{actor_user_id:U,route_id:R,route_version:1});
 }finally{await db.close();}
});
test('downstream audit failure rolls back route, callers, generation, jobs and receipt together',async()=>{
 const db=await setup();try{
 await db.exec("create function amux.test_audit_failure() returns trigger language plpgsql as $$begin raise exception 'test audit unavailable';end$$; create trigger test_audit_failure before insert on amux.app_api_audit_events for each row execute function amux.test_audit_failure()");
 await denied(db,'P0001',()=>put(db));
 await db.exec('drop trigger test_audit_failure on amux.app_api_audit_events');
 assert.equal((await put(db)).version,1);
 }finally{await db.close();}
});

const desired = input({ callerAppIds: [A, id(13)] });
const pending = { id: R, targetAppId: B, ...desired, version: 1, desiredGeneration: 1, appliedGeneration: null,
  state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
function defaultManagement(data: unknown, disabled = false, user: string | null = U) {
  const calls: { name: string; args: any }[] = [];
  const app = createApp({
    stageOneManagement: { environmentId: E, defaultAccess: true, disabled },
    createAuthRepository: () => ({}),
    createRepository: () => makeStageOneManagementRepo({
      getCurrentUser: async () => ({ data: { user: user && { id: user } } }),
      serviceRoleClient: async () => ({ from: legacyCallerMode,
        async rpc(name: string, args: any) {
          calls.push({ name, args });
          return { data, error: user === V ? { code: 'PT403', message: 'raw-secret' } : null };
        },
      }),
    }),
  });
  const headers = { authorization: 'Bearer current', 'content-type': 'application/json', 'idempotency-key': 'first' };
  const path = '/v1/apps/' + B + '/internal-api/routes';
  return { calls, list: () => app.request(path + '?environmentId=' + E, { headers }),
    save: (patch = {}, query = '') => app.request(path + '/' + R + query, {
      method: 'PUT', headers, body: JSON.stringify({ ...desired, environmentId: E, expectedVersion: 0, ...patch }),
    }) };
}

test('default PUT authenticates, seals each candidate for its own caller and returns only a pending receipt', async t => {
  const { open } = await import('../../src/lib/provisioning/app-secrets.js');
  const previous = process.env.APP_SECRETS_ENCRYPTION_KEY;
  t.after(() => { if (previous === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY; else process.env.APP_SECRETS_ENCRYPTION_KEY = previous; });
  delete process.env.APP_SECRETS_ENCRYPTION_KEY;
  const invalid = defaultManagement(pending, false, null);
  assert.equal((await invalid.save()).status, 401);
  assert.deepEqual(invalid.calls, []);
  const client = defaultManagement({ ...pending, ciphertext: 'raw-secret' });
  assert.equal((await client.save()).status, 503);
  assert.equal((await client.save({ teamId: U })).status, 422);
  assert.equal((await client.save({}, '?teamId=' + U)).status, 422);
  assert.deepEqual(client.calls, []);
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString('base64');
  const denied = await defaultManagement(pending, false, V).save();
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /raw-secret/);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await client.save()).json(), pending);
    const { name, args } = client.calls[i];
    assert.equal(name, 'app_api_default_put_route');
    const { p_ciphertexts, ...fields } = args;
    assert.deepEqual(fields, { p_caller_user_id: U, p_environment_id: E, p_target_app_id: B, p_route_id: R,
      p_input: desired, p_expected_version: 0, p_idempotency_key: 'first' });
    assert.deepEqual(Object.keys(p_ciphertexts), desired.callerAppIds);
    for (const caller of desired.callerAppIds) {
      assert.equal(Buffer.from(open('app_api_caller:' + E + ':' + caller + ':v1', p_ciphertexts[caller]), 'base64url').length, 32);
    }
  }
  assert.notEqual(client.calls[0].args.p_ciphertexts[A], client.calls[1].args.p_ciphertexts[A]);
});

test('disabled default access retains GET and revocation without sealing even when callers remain in input', async () => {
  const off = defaultManagement({ ...pending, enabled: false }, true);
  assert.equal((await off.save()).status, 403);
  assert.deepEqual(off.calls, []);
  assert.equal((await off.save({ enabled: false })).status, 200);
  assert.deepEqual(off.calls[0].args.p_ciphertexts, {});
  const read = defaultManagement([], true);
  assert.equal((await read.list()).status, 200);
  assert.deepEqual(read.calls, [{ name: 'app_api_default_list_routes', args: { p_caller_user_id: U, p_environment_id: E, p_target_app_id: B } }]);
});

test('default GET reports only acknowledged subsets, rejecting missing or inconsistent evidence', async () => {
  const applied = { ...pending, state: 'applied', appliedGeneration: 1, riskCodes: [] };
  for (const row of [
    { ...pending, state: 'failed', riskCodes: ['publication_failed'], errorCode: 'ROUTE_NOT_PUBLISHED',
      preparationState: 'failed', preparationErrorCode: 'KEY_CAPACITY', effectiveCallerAppIds: [] },
    ...['waiting_key','waiting_deploy','verifying','publishing','suspended'].map(preparationState =>
      ({ ...pending, preparationState, effectiveCallerAppIds: [] })),
    { ...pending, preparationState: 'partial', preparationErrorCode: 'caller_failed', effectiveCallerAppIds: [A] },
    { ...pending, preparationState: 'partial', preparationErrorCode: null, effectiveCallerAppIds: [A] },
    { ...applied, preparationState: 'ready', effectiveCallerAppIds: desired.callerAppIds },
    { ...applied, enabled: false, state: 'disabled', preparationState: 'disabled', effectiveCallerAppIds: [] },
  ]) {
    const response = await defaultManagement([{ ...row, ciphertext: 'raw-secret' }]).list();
    assert.deepEqual(await response.json(), { items: [row], nextCursor: null });
  }
  for (const row of [applied, { ...applied, preparationState: 'ready', effectiveCallerAppIds: [A] },
    ...[[A, A], [B], [], desired.callerAppIds].map(effectiveCallerAppIds => ({ ...pending, preparationState: 'partial', effectiveCallerAppIds })),
    { ...pending, preparationState: 'failed', effectiveCallerAppIds: [] },
    { ...pending, preparationState: 'partial', preparationErrorCode: 'raw-secret', effectiveCallerAppIds: [A] },
    { ...pending, preparationState: 'raw-secret', effectiveCallerAppIds: [] },
    { ...pending, targetAppId: A, preparationState: 'waiting_key', effectiveCallerAppIds: [] }]) {
    const response = await defaultManagement([row]).list();
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /raw-secret/);
  }
});

test('default provider capacity conflict emits a sanitized alert, other conflicts remain generic', async t => {
  const prior = process.env.APP_SECRETS_ENCRYPTION_KEY;
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');
  t.after(() => { if (prior === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY; else process.env.APP_SECRETS_ENCRYPTION_KEY = prior; });
  const errors = t.mock.method(console, 'error', () => {});
  for (const message of ['app_api_provider_limit', 'app_api_provider_limit raw-secret']) {
    const repo = makeStageOneManagementRepo({
      getCurrentUser: async () => ({ data: { user: { id: U } } }),
      serviceRoleClient: async () => ({ from: legacyCallerMode, rpc: async () => ({ error: { code: 'PT409', message, details: 'raw-secret' } }) }),
    });
    await assert.rejects(repo.putStageOneRoute(B, R, { ...desired, method: 'GET' }, 0, 'capacity', E, undefined, 'default'),
      (error: any) => error.statusCode === 409 && !error.message.includes('raw-secret') &&
        /capacity/i.test(error.message) === (message === 'app_api_provider_limit'));
  }
  assert.equal(errors.mock.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(errors.mock.calls[0].arguments), /raw-secret/);
});

test('unconfigured direct controller permits only GET, suspension and revocation in default mode', async () => {
  const admin = 'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001';
  for (const [flag, origin] of [[undefined, admin], ['false', admin], ['true', undefined], ['true', 'http://wrong.invalid']]) {
    const calls: string[] = [];
    const app = createApp({
      stageOneManagement: readStageOneManagementConfig({ APP_API_GATEWAY_ENVIRONMENT_ID: E,
        APP_API_DIRECT_KONG_ENABLED: flag, APP_API_DIRECT_KONG_ADMIN_ORIGIN: origin }),
      createAuthRepository: () => ({}),
      createRepository: () => ({
        putStageOneRoute: async () => { calls.push('put'); return { ...pending, enabled: false }; },
        applyEnrollmentAction: async () => { calls.push('action'); return {}; },
        listStageOneRoutes: async () => { calls.push('list'); return []; },
      }),
    });
    const request = (path: string, method: string, body?: unknown) => app.request('/v1/apps/' + B + '/internal-api/' + path,
      { method, headers: { authorization: 'Bearer current', 'content-type': 'application/json', 'idempotency-key': 'key' },
        body: JSON.stringify(body) });
    const putRoute = (enabled: boolean) => request('routes/' + R, 'PUT', { ...desired, enabled, expectedVersion: 1, environmentId: E });
    const action = (action: string) => request('enrollment/actions', 'POST', { environmentId: E, role: 'provider', action,
      expectedVersion: 1, ...(action === 'acknowledge_guard_risk' && { attemptId: R }) });
    assert.equal((await putRoute(true)).status, 503);
    assert.equal((await action('retry')).status, 503);
    assert.equal((await action('acknowledge_guard_risk')).status, 503);
    assert.deepEqual(calls, []);
    assert.equal((await request('routes?environmentId=' + E, 'GET')).status, 200);
    assert.equal((await putRoute(false)).status, 200);
    assert.equal((await action('suspend')).status, 202);
    assert.deepEqual(calls, ['list','put','action']);
  }
});
