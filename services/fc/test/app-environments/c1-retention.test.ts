import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { fcRetention } from "../../src/lib/app-environments/fc-retention.js";

const target = { appId:"00000000-0000-4000-8000-000000000001", environmentId:"00000000-0000-4000-8000-000000000002",
  accountId:"123", region:"cn-hangzhou", functionId:"id", functionName:"demo" };
const pageOf = plan => [{ appId:target.appId, environmentId:target.environmentId, plan }];
const env = { APPS_FC_ORIGIN_MODE:"private-trigger-jwt",
  APPS_FC_GC_ENABLED:"true", APPS_FC_SINGLE_WRITER:"true" };
const candidate = { versionId:"1", publisher:"first", pending:false };
const plan = { target, generation:"7", revision:"4", serving:"7", aliasOwner:"last", triggerId:"http-id",
  versions:{"1":"first","7":"last"}, candidates:[candidate], profile:null };
function fixture(settings = env, overrides = {}, pending = false, inventory = plan) {
  const actions: string[] = [];
  let present = true;
  const page = (body: any) => async () => ({ body });
  const client = {
    getFunctionWithOptions: async (_,req) => {
      if (!present && req.qualifier==="1") throw {code:"VersionNotFound",statusCode:404};
      return {body:target};
    },
    listFunctionVersionsWithOptions: async () => ({body:{versions:[
      ...(present ? [{versionId:"1",description:"teamclu:first"}] : []), {versionId:"7",description:"teamclu:last"}]}}),
    listTriggersWithOptions:page({triggers:[{triggerName:"http",triggerType:"http",triggerId:"http-id",qualifier:"stable"}]}),
    listCustomDomainsWithOptions:page({customDomains:[]}),
    listScalingConfigsWithOptions:page({scalingConfigs:[]}),
    listAliasesWithOptions:page({aliases:[{aliasName:"stable",versionId:"7",description:"teamclu:last"}]}),
    deleteFunctionVersionWithOptions:async (_,id) => {actions.push("delete:"+id); present=false;},
    ...overrides,
  };
  const provider = makeFcVersions(client as any,target);
  const db = {rpc:async (_, {p_action,p_input}) => {
    actions.push(p_action);
    const data = ["schedule","list"].includes(p_action) ? pageOf({...inventory,candidates:[{...candidate,pending}]})
      : p_action==="claim" ? {target,operationId:"gc",versionId:p_input.versionId,pending,publisher:"first"} : true;
    return {data,error:null};
  }};
  const gc = fcRetention(db,settings,()=>provider);
  return {actions,provider,run:()=>gc.runFcGcTick(Date.now()+40_000),gc};
}

test("dry-run is read-only and depleted heartbeat budget does not start work",async()=>{
  const {gc,actions,run}=fixture({...env,APPS_FC_GC_ENABLED:"false"});
  await gc.runFcGcTick(Date.now());
  assert.deepEqual(actions,[]);
  assert.deepEqual(await run(),{deleted:0,skipped:1});
  assert.deepEqual(actions,["list"]);
});
test("one exact version delete followed by confirmed absence",async()=>{
  const {actions,run}=fixture();
  assert.deepEqual(await run(),{deleted:1,skipped:0});
  assert.deepEqual(actions,["schedule","claim","delete:1","absent"]);
});
test("unknown never redispatches, including on restart",async()=>{
  for(const pending of [false,true]){
    let deletes=0;
    const {actions,run}=fixture(env,{deleteFunctionVersionWithOptions:async()=>{deletes++; throw Error("timeout");}},pending);
    assert.equal((await run()).deleted,0);
    assert.equal(deletes,pending?0:1);
    assert.ok(!actions.includes("absent"));
  }
});
test("incomplete pagination, external alias, missing writer authority or replaced function never issue deletes",async()=>{
  for(const overrides of [
    {listAliasesWithOptions:async()=>({body:{aliases:[],nextToken:"repeat"}})},
    {listAliasesWithOptions:async()=>({body:{aliases:[{aliasName:"beta",versionId:"1"}]}})},
    {getFunctionWithOptions:async()=>({body:{...target,functionId:"replaced"}})},
    {listFunctionVersionsWithOptions:async()=>({body:{versions:[{versionId:"1",description:"other"}]}})},
    {listCustomDomainsWithOptions:async()=>({body:{customDomains:[{routeConfig:{routes:[{functionName:"demo",qualifier:"1"}]}}]}})},
    null]){
    const {actions,run}=fixture(overrides?env:{...env,APPS_FC_SINGLE_WRITER:"false"},overrides??{});
    assert.equal((await run()).deleted,0);
    assert.ok(!actions.includes("delete:1"));
  }
});

test("GC stops when a registered retained version disappears before dispatch", async () => {
  const inventory = {...plan, versions:{...plan.versions, "6":"retained"}};
  for (const disappearsOnRead of [1, 2]) {
    let reads = 0;
    const {actions, run} = fixture(env, {
      listFunctionVersionsWithOptions: async () => ({body:{versions:[
        {versionId:"1",description:"teamclu:first"},
        ...(++reads < disappearsOnRead ? [{versionId:"6",description:"teamclu:retained"}] : []),
        {versionId:"7",description:"teamclu:last"},
      ]}}),
    }, false, inventory);
    assert.deepEqual(await run(), {deleted:0,skipped:1});
    assert.deepEqual(actions, ["schedule","skip"]);
  }
});

test("a missing pending version still reconciles via an exact 404 without a delete", async () => {
  const {actions, run} = fixture(env, {
    listFunctionVersionsWithOptions: async () => ({body:{versions:[{versionId:"7",description:"teamclu:last"}]}}),
    getFunctionWithOptions: async (_, request) => {
      if (request.qualifier === "1") throw {code:"VersionNotFound",statusCode:404};
      return {body:target};
    },
  }, true);
  assert.deepEqual(await run(), {deleted:1,skipped:0});
  assert.deepEqual(actions, ["schedule","claim","absent"]);
});

test("uninstall refuses foreign children and tears down only managed stable before numeric versions",async()=>{
  let stable=true;
  let reads=0;
  let versions=["1","7"];
  const actions:string[]=[];
  const {provider}=fixture(env,{
    getFunctionWithOptions:async(_,req)=>{
      if (req.qualifier && !versions.includes(req.qualifier)) throw {code:"VersionNotFound",statusCode:404};
      return {body:target};
    },
    listAliasesWithOptions:async()=>({body:{aliases:stable?[{aliasName:"stable",versionId:"7",description:"teamclu:last"}]:[]}}),
    listFunctionVersionsWithOptions:async()=>({body:{versions:versions.map(versionId=>({versionId,description:"teamclu:"+plan.versions[versionId]}))}}),
    listTriggersWithOptions:async(_,req,headers,runtime)=>{
      reads++;
      assert.ok(runtime.connectTimeout>=15_000 && runtime.readTimeout>=15_000);
      assert.equal(runtime.autoretry,false);
      return {body:{triggers:[]}};
    },
    deleteAliasWithOptions:async (_,id)=>{actions.push(id);stable=false;},
    deleteFunctionVersionWithOptions:async (_,id)=>{actions.push(id);versions=versions.filter(x=>x!==id);},
  });
  const signal=new AbortController().signal;
  await assert.rejects(provider.cleanupManaged!({...plan,versions:{"7":"last"}},"aliases",signal,()=>{}));
  await assert.rejects(provider.cleanupManaged!(plan,"versions",signal,()=>{}));
  assert.deepEqual(actions,[]);
  reads=0;
  await provider.cleanupManaged!(plan,"aliases",signal,()=>{});
  assert.equal(reads,1);
  assert.equal(await provider.cleanupManaged!(plan,"versions",signal,()=>{}),"1");
  assert.equal(await provider.cleanupManaged!({...plan,versions:{"7":"last"}},"versions",signal,()=>{}),"7");
  await provider.cleanupManaged!(plan,"function",signal,()=>{});
  assert.deepEqual(actions,["stable","1","7"]);
});

test("offline inventory never treats a timed out trigger list as empty",async()=>{
  let writes=0;
  const {provider}=fixture(env,{
    listTriggersWithOptions:async()=>{throw new Error("RequestTimeoutError");},
    deleteAliasWithOptions:async()=>{writes++;},
  });
  await assert.rejects(provider.cleanupManaged!(plan,"aliases",new AbortController().signal,()=>{writes++;}));
  assert.equal(writes,0);
});

test("version-aware B1 uninstall checks persisted mode and never selects bulk child removal",async t=>{
  const { environmentQueue } = await import("../../src/lib/app-environments/uninstall.js");
  const { environmentOperations } = await import("../../src/lib/app-environments/operations.js");
  const {randomUUID}=await import("node:crypto");
  const saved={...process.env};
  t.after(()=>{process.env=saved;});
  const {appId,environmentId}=target;
  const code="e-k7m2q9vx4n8p";
  const fence={appId,environmentId,operationId:randomUUID(),generation:"7",attemptId:null,token:null};
  const resources={app:{id:appId,org_id:randomUUID(),slug:"demo",app_code:"a-k7m2q9vx4n8p",
    infra_profile:null,function_naming_mode:"environment_code",fc_function_name:code,fc_region:target.region},
    environmentId,code,initial:false,generation:"7",currentDeploymentId:randomUUID(),
    bindings:[["function_address",code],["function","id"],["trigger","http-id"]].map(([purpose,external_id])=>({
      purpose,external_id,evidence:{functionName:code,...(purpose==="trigger"?{version:"stable",stableVersionId:"7"}:{})},
      account_id:"123",region:target.region,infra_profile:null,is_exclusive:true,subpath:"",generation:"1",
      resource_locator:purpose+":"+external_id}))};
  const calls:string[]=[];
  const remaining={...plan.versions};
  const cloud={...plan.versions};
  let checkpoint=false;
  const db={rpc:async(name,args)=>{
    if(name==="begin_fc_uninstall")return {data:fence,error:null};
    if(name==="read_fc_mode")return {data:"stable",error:null};
    assert.equal(name,"fc_uninstall");
    if (args.p_action==="page") {
      assert.equal(args.p_input.step,"versions");
      delete remaining[args.p_input.versionId];
      calls.push("confirmed:"+args.p_input.versionId);
    }
    if (args.p_action==="unknown") calls.push("unknown");
    return {data:args.p_action==="claim"?{inventory:{...plan,versions:{...remaining},target:{...target,functionName:code}},
      lease:{...fence,owner:randomUUID()},resources,steps:{httpTrigger:{status:"succeeded"},originDomain:{status:"succeeded"},...(checkpoint?{aliases:{status:"succeeded"}}:{})}}:true,error:null};
  }};
  Object.assign(process.env,env,{ALIYUN_ACCOUNT_ID:"123",APPS_REGION:target.region,APPS_OSS_BUCKET:"archive",
    APPS_FC_GC_ENABLED:"false"});
  const ops=environmentOperations(db,"user",{appId,environmentId,mode:"active"});
  assert.deepEqual(await ops.beginEnvironmentOperation("undeploy","revision","key",undefined,true),fence);
  for(const mode of ["adopting",null,"stable"]) {
    process.env.APPS_FC_SINGLE_WRITER=mode==="stable" ? "false" : "true";
    const seen=[];
    const blocked=environmentQueue({rpc:async name=>{seen.push(name);return {data:mode};}});
    await assert.rejects(blocked.uninstallEnvironment(fence,{},Date.now()+60_000));
    assert.deepEqual(seen,["read_fc_mode"]);
  }
  process.env.APPS_FC_SINGLE_WRITER="true";
  const status=await environmentQueue(db).uninstallEnvironment(fence,{
    cleanupManaged:async(_,step)=>{calls.push(step);},deleteChildren:async()=>assert.fail(),
    verifyRemoval:async()=>!calls.includes("removed"),deleteFunction:async()=>{calls.push("removed");},
  },Date.now()+60_000);
  assert.equal(status,"offline");
  assert.deepEqual(calls,["aliases","versions","function","removed"]);
  calls.length=0;
  checkpoint=true;
  let timeout=false;
  const {provider}=fixture(env,{
    getFunctionWithOptions:async(_,req)=>{
      if(req.qualifier && !(req.qualifier in cloud)) throw {statusCode:404,code:"VersionNotFound"};
      return {body:{...target,functionName:code}};
    },
    listAliasesWithOptions:async()=>({body:{aliases:[]}}),
    listTriggersWithOptions:async()=>({body:{triggers:[]}}),
    listFunctionVersionsWithOptions:async(_,req)=>{
      if (timeout) return new Promise(()=>{});
      const ids=Object.keys(cloud);
      const versions=ids.slice(req.nextToken?1:0,req.nextToken?2:1).map(versionId=>({versionId,description:"teamclu:"+cloud[versionId]}));
      return {body:{versions,nextToken:ids.length>1&&!req.nextToken?"next":undefined}};
    },
    deleteFunctionVersionWithOptions:async(_,id)=>{calls.push("delete:"+id);delete cloud[id];},
  });
  const tick=()=>environmentQueue(db).uninstallEnvironment(fence,{
    cleanupManaged:provider.cleanupManaged,callTimeoutMs:50,deleteChildren:async()=>assert.fail(),
    verifyRemoval:async()=>!calls.includes("removed"),deleteFunction:async()=>{calls.push("removed");},
  },Date.now()+1_000);
  assert.equal(await tick(),"pending");
  assert.deepEqual(calls,["delete:1","confirmed:1"]);
  timeout=true;
  assert.equal(await tick(),"pending");
  timeout=false;
  assert.equal(await tick(),"pending");
  assert.equal(await tick(),"offline");
  assert.deepEqual(calls,["delete:1","confirmed:1","delete:7","confirmed:7","removed"]);
});

test("authenticated app cron tick includes read-only FC scan with its service client",async t=>{
  const {registerApps}=await import("../../src/lib/routes/apps.js");
  const {appsSupabase}=await import("../fixtures/apps-repository.js");
  const saved={...process.env};
  t.after(()=>{process.env=saved;});
  Object.assign(process.env, env, {APPS_FC_GC_ENABLED:"false"});
  const db=appsSupabase({sharedState:{app_lifecycle_operations:[],app_cron_jobs:[]}});
  const actions:string[]=[];
  db.rpc=async(name,args)=>{
    if(name==="environment_maintenance" && args.p_action==="list")actions.push(args.p_action);
    return {data:[],error:null};
  };
  let tick;
  const register=(path,options,handler)=>{if(path==="/v1/internal/app-cron/tick")tick=handler;};
  registerApps({post:register,get:register,put:register,patch:register,delete:register} as any,{
    createServiceRoleClient:()=>db,makeAppUndeployDeps:()=>({}),
  });
  await tick();
  assert.deepEqual(actions,["list"]);
});

test("a claim refused after planning causes zero cloud writes",async()=>{
  const {provider,actions}=fixture();
  const {runFcGcTick}=fcRetention({rpc:async(_,{p_action})=>p_action==="schedule"?{data:pageOf(plan)}:{error:{code:"PT409"}}},env,()=>provider);
  assert.equal((await runFcGcTick(Date.now()+30_000)).deleted,0);
  assert.deepEqual(actions,[]);
});

test("timeout after acceptance can only settle by readback, never another delete", async () => {
  let deleted = false;
  let writes = 0;
  const {run,actions} = fixture(env, {
    deleteFunctionVersionWithOptions: async () => { writes++; deleted = true; throw Error("timeout"); },
    listFunctionVersionsWithOptions: async () => ({body:{versions:[
      ...(deleted ? [] : [{versionId:"1",description:"teamclu:first"}]), {versionId:"7",description:"teamclu:last"},
    ]}}),
    getFunctionWithOptions: async (_, request) => {
      if (deleted && request.qualifier === "1") throw {statusCode:404,code:"VersionNotFound"};
      return {body:target};
    },
  });
  assert.deepEqual(await run(),{deleted:1,skipped:0});
  assert.equal(writes,1);
  assert.deepEqual(actions,["schedule","claim","absent"]);
});

test("a pending version still present cannot starve another eligible version",async()=>{
  const remaining = {versionId:"2",publisher:"second",pending:false};
  const work = {...plan,versions:{...plan.versions,"2":"second"},candidates:[{...candidate,pending:true},remaining]};
  const actions:string[]=[];
  const db = {rpc:async (_,{p_action,p_input})=>{
    actions.push(p_action);
    return {data:p_action==="schedule"?pageOf(work):p_action==="claim"?{target,operationId:"gc",...remaining,versionId:p_input.versionId}:true};
  }};
  const ops = {checkGc:async()=>true,absent:async ref=>ref.versionId==="2",
    remove:async(ref,claim)=>{await claim(); actions.push("delete:"+ref.versionId);}};
  await fcRetention(db,env,()=>ops as any).runFcGcTick(Date.now()+40_000);
  assert.deepEqual(actions,["schedule","claim","delete:2","absent"]);
});

test("deadline crossed while waiting for GC ticket cancels before dispatch and permits a later scan", async t=>{
  const {provider,actions}=fixture();
  let now=1_000;
  t.mock.method(Date,"now",()=>now);
  const db={rpc:async(name,{p_action,p_ticket})=>{
    if(name==="fc_gc_cancel"){
      assert.equal(p_ticket.operationId,"gc");
      actions.push("cancel");
      return {data:true};
    }
    if(p_action==="claim")now=5_001;
    actions.push(p_action);
    return {data:p_action==="schedule"?pageOf(plan):p_action==="claim"?{target,...candidate,operationId:"gc"}:true};
  }};
  const gc=fcRetention(db,env,()=>provider);
  assert.deepEqual(await gc.runFcGcTick(5_000),{deleted:0,skipped:1});
  assert.deepEqual(actions,["schedule","claim","cancel"]);
  assert.deepEqual(await gc.runFcGcTick(55_000),{deleted:1,skipped:0});
  assert.deepEqual(actions.slice(3),["schedule","claim","delete:1","absent"]);
});

test("GC advances past ineligible rows without accepting an inventory from another environment",async()=>{
  const after=[];
  const other="00000000-0000-4000-8000-000000000003";
  const db={rpc:async(name,args)=>{
    assert.equal(name,"environment_maintenance");
    after.push(args.p_after);
    return {data:after.length===1?[{appId:target.appId,environmentId:other,plan:null}]:
      [{appId:target.appId,environmentId:other,plan}]};
  }};
  const tick=()=>fcRetention(db,env,()=>assert.fail()).runFcGcTick(Date.now()+30000);
  await tick();
  await assert.rejects(tick(),/fc_gc_unverified/);
  assert.equal(after[1],other);
});

test("a slow first GC candidate cannot skip its sibling on every heartbeat",async t=>{
  const after=[];
  let now=1000;
  t.mock.method(Date,"now",()=>now);
  const second={...target,environmentId:"00000000-0000-4000-8000-000000000003"};
  const db={rpc:async(name,args)=>{
    if(name!=="environment_maintenance")return {data:true};
    after.push(args.p_after);
    return {data:after.length===1?[...pageOf(plan),{...second,plan:{...plan,target:second}}]:[]};
  }};
  const ops={checkGc:async()=>{now=5001;return false;},absent:async()=>false};
  const tick=()=>fcRetention(db,env,()=>ops as any).runFcGcTick(now+4000);
  await assert.rejects(tick(),/fc_gc_deadline/);
  await tick();
  assert.equal(after[1],target.environmentId);
});

test("private origin lost while claiming cancels the ticket without issuing DELETE",async()=>{
  const settings={...env};
  const {provider,actions}=fixture();
  const db={rpc:async(name,{p_action})=>{
    if(name==="fc_gc_cancel"){actions.push("cancel");return {data:true};}
    if(p_action==="claim")settings.APPS_FC_ORIGIN_MODE="public";
    return {data:p_action==="schedule"?pageOf(plan):p_action==="claim"?{target,...candidate,operationId:"gc"}:true};
  }};
  await fcRetention(db,settings,()=>provider).runFcGcTick(Date.now()+30000);
  assert.deepEqual(actions,["cancel"]);
});
