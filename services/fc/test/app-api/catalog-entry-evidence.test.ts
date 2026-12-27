import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { createApp } from '../../src/app.js';
import { makeDiagnosticRepo } from '../../src/lib/supabase-repo/app-api-diagnostics.js';
import { api, id } from './catalog-access-fixture.js';

const path = api+'entry-evidence';
const proof = { namespaceReserved:true, guardStatus:'probe_passed', teamId:id(2),
  appEnvironmentId:null, version:'a'.repeat(32) };
const origin = { status:'protected', internetUrlDisabled:true, customDomainAuth:'jwt', httpsOnly:true, driftFields:[] };
const row = {id:id(1), slug:'qa', function_naming_mode:'legacy', fc_status:'live', fc_function_name:'private-name',
  fc_endpoint:'https://private-name.example.invalid', fc_region:'cn-hangzhou', deployed_revision:'rev', deploy_token:null};

function fixture(opts: {first?:any; second?:any; deny?:string; revoke?:string; app?:any; next?:any;
  read?: (row:any, reader:any, signal:AbortSignal)=>Promise<any>; anonymous?:boolean; disabled?:boolean}={}) {
  let checks = 0, reads = 0, clouds = 0;
  const db = {
    async rpc(name:string,args:any) {
      assert.equal(name,'app_api_entry_evidence');
      assert.deepEqual(args,{p_caller_user_id:id(4),p_app_id:id(1),p_environment_id:id(3)});
      const code = ++checks === 1 ? opts.deny : opts.revoke;
      return {data:{...proof,...(checks===1 ? opts.first : opts.second)},error:code?{code,message:'private-name'}:null};
    },
    from(name:string) {
      assert.equal(name,'apps');
      return {select:()=>({
        eq(){return this;},
        async maybeSingle(){ return {data:{...row,...opts.app,...(++reads===1?{}:opts.next)},error:null}; },
      })};
    },
  };
  const app = createApp({
    stageOneManagement:{environmentId:id(3), defaultAccess:!opts.disabled},
    createAuthRepository:()=>({}),
    createRepository:()=>makeDiagnosticRepo({
      getCurrentUser:async()=>({data:{user:opts.anonymous?null:{id:id(4)}}}),
      serviceRoleClient:async()=>db,
      readAppOriginSecurity:async (target, reader, signal) => {
        clouds++;
        assert.ok(signal instanceof AbortSignal);
        return opts.read ? opts.read(target,reader,signal) : {...origin,secret:'private-name'} as any;
      },
    }),
  });
  return {call:(suffix='',method='GET',headers={})=>app.request(path+suffix,{method,headers:{authorization:'Bearer test',...headers}}),
    counts:()=>[checks,reads,clouds]};
}

test('entry evidence is a no-store, closed projection of current provider configuration',async()=>{
  const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml',import.meta.url),'utf8'));
  const route=spec.paths['/v1/apps/{appId}/internal-api/entry-evidence'];
  assert.deepEqual(Object.keys(route),['get']);
  const f=fixture();
  const response=await f.call();
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control')??'',/no-store/);
  const data=await response.json() as any;
  assert.equal(new Date(data.checkedAt).toISOString(),data.checkedAt);
  assert.deepEqual(data,{namespaceReserved:true,originStatus:'protected',guardStatus:'probe_passed',checkedAt:data.checkedAt,reasons:[]});
  assert.deepEqual(Object.keys(data).sort(),spec.components.schemas.ApiEntryEvidence.required.sort());
  assert.deepEqual(f.counts(),[2,2,1]);
});

test('rejects invalid scope before provider reads',async()=>{
  for (const [options,status] of [
    [{anonymous:true},401],[{disabled:true},404],[{deny:'PT403'},403],[{deny:'PT404'},404],
    [{deny:'PT409'},409],[{deny:'XX000'},503],[{first:{version:''}},503],
    [{app:{multi_environment_enabled_at:'now'}},409],[{first:{appEnvironmentId:id(6)}},409],
  ] as const) {
    const f=fixture(options);
    const r=await f.call();
    assert.equal(r.status,status,JSON.stringify(options));
    assert.doesNotMatch(await r.text(),/private-name/);
    assert.equal(f.counts()[2],0);
  }
  const f=fixture();
  assert.equal((await f.call('?url=bad')).status,422);
  assert.equal((await f.call('','POST')).status,404);
  assert.deepEqual(f.counts(),[0,0,0]);
});

test('discards stale results on role loss, a new attempt or a changed target',async()=>{
  for (const [opts,status] of [[{revoke:'PT403'},403],[{second:{version:'b'.repeat(32)}},409],
    [{next:{fc_function_name:'other'}},409],[{second:{guardStatus:null}},409]] as const) {
    const f=fixture(opts);
    const response=await f.call();
    assert.equal(response.status,status);
    assert.doesNotMatch(await response.text(),/private-name|probe_passed/);
    assert.equal(f.counts()[2],1);
  }
});

test('origin drift, lack of evidence and App risk acceptance remain independent',async()=>{
  const risky={namespaceReserved:false,guardStatus:'risk_accepted'};
  const f=fixture({first:risky,second:risky,read:async()=>({...origin,status:'drift',internetUrlDisabled:false,
    driftFields:['extraHttpTriggers','customDomainAliases','private-name']})});
  const data=await (await f.call()).json() as any;
  assert.equal(data.guardStatus,'risk_accepted');
  assert.equal(data.originStatus,'drift');
  assert.deepEqual(data.reasons.sort(),['domain_alias','extra_trigger','namespace_unreserved','origin_drift','public_url','risk_accepted']);
  for (const read of [async()=>{throw Error('private-name');}, async()=>({status:'protected'}),async()=>null]) {
    const r=await (await fixture({read}).call()).json() as any;
    assert.equal(r.originStatus,'unavailable');
    assert.equal(r.guardStatus,'probe_passed');
    assert.deepEqual(r.reasons,['origin_unavailable']);
  }
  const inactive=fixture({first:{guardStatus:null},second:{guardStatus:null},app:{fc_status:'idle'}});
  const result=await (await inactive.call()).json() as any;
  assert.equal(result.guardStatus,null);
  assert.equal(result.originStatus,'unavailable');
  assert.equal(inactive.counts()[2],0);
});

test('declared body or streaming inputs are rejected before any reads',async()=>{
  const f=fixture();
  for (const headers of [{'content-length':'12'},{'transfer-encoding':'chunked'}]) {
    assert.equal((await f.call('','GET',headers)).status,422);
  }
  assert.deepEqual(f.counts(),[0,0,0]);
});

test('A1 uses the immutable initial environment and rejects binding changes',async()=>{
  const scope={appEnvironmentId:id(6),guardStatus:'risk_accepted'};
  const app={app_environment_migrations:{phase:'active',app_id:id(1),initial_environment_id:id(6),
    app_environments:{app_id:id(1),id:id(6),code:'e-0123456789ab',lifecycle:'active'}},default_environment_id:id(9)};
  const options={app,first:scope,second:scope};
  let code;
  const f=fixture({...options,read:async target=>{code=target.environment_code;return origin;}});
  const data=await (await f.call()).json() as any;
  assert.equal(code,'e-0123456789ab');
  assert.equal(data.originStatus,'protected');
  assert.deepEqual(data.reasons,['risk_accepted']);
  const legacy={...scope,guardStatus:null};
  const adopted=fixture({first:legacy,second:legacy,app:{...app,
    migrationAudit:{verified:true,reasonCodes:['legacy_adoption','zip_status_missing']}}});
  const report=await (await adopted.call()).json() as any;
  assert.equal(report.guardStatus,null);
  assert.deepEqual(report.reasons,['guard_unverified']);
  const changed=fixture({...options,next:{app_environment_migrations:null,default_environment_id:null}});
  assert.equal((await changed.call()).status,409);
});

test('a late management response never overrides lost access',async t=>{
  const controller=new AbortController();
  t.mock.method(AbortSignal,'timeout',()=>controller.signal);
  const read=async()=>{controller.abort();return origin;};
  const f=fixture({read,revoke:'PT403'});
  assert.equal((await f.call()).status,403);
  assert.deepEqual(f.counts(),[2,2,1]);
  const stale=await (await fixture({read}).call()).json() as any;
  assert.equal(stale.originStatus,'unavailable');
});

test('the internal API workspace can check App permissions without FC origin reads',async()=>{
  const { appsRepo,appsSupabase } = await import('../fixtures/apps-repository.js');
  let reads=0;
  const repo=appsRepo(appsSupabase({seed:{apps:[{id:'app-1',team_id:'team-1',org_id:'org-1',
    created_by_actor_id:'actor-app-1',name:'test',slug:'test',type:'static_web',visibility:'team',
    provision_status:'pending',app_code:'a-k7m2q9vx4n8p',created_at:'2026-12-27T00:00:00Z',updated_at:'2026-12-27T00:00:00Z'}]}}),
    {readAppOriginSecurity:async()=>{reads++;return origin;}});
  const app=createApp({createAuthRepository:()=>({}),createRepository:()=>repo});
  const get=(query:string)=>app.request('/v1/apps/app-1'+query,{headers:{authorization:'Bearer test'}});
  const response=await get('?includeOriginSecurity=false');
  assert.equal(response.status,200);
  assert.equal(reads,0);
  const data=await response.json() as any;
  assert.equal('originSecurity' in data,false);
  assert.equal(typeof data.canManageDeployment,'boolean');
  for(const q of ['?includeOriginSecurity=no','?includeOriginSecurity=false&includeOriginSecurity=true']){
    assert.equal((await get(q)).status,400);
  }
  assert.equal(reads,0);
});

test('FC managed HTTP with domain JWT and private HTTPS use different origin policies', async()=>{
  for (const [customDomainAuth,httpsOnly,status] of [
    ['jwt',false,'protected'], ['none',true,'protected'], ['none',false,'drift'],
    ['jwt',null,'unavailable'],
  ] as const) {
    const f=fixture({read:async()=>({...origin,customDomainAuth,httpsOnly})});
    const result=await (await f.call()).json() as any;
    assert.equal(result.originStatus,status);
  }
});
