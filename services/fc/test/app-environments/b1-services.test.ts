import { test } from "node:test";
import assert from "node:assert/strict";
import { makeActionLoginReader, withActionLogin } from "../../src/lib/app-main-session/index.js";
import { appFileKey } from "../../src/lib/provisioning/app-files.js";

const appId="00000000-0000-4000-8000-000000000001";
const ids=["00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003"];

test("action login follows each host's main session even within cache TTL",async()=>{
  const read=makeActionLoginReader(()=>{
    let target="";
    return {from(){return this},select(){return this},eq(k:string,v:string){if(k==="environment_id")target=v;return this},
      maybeSingle(){return {data:{enabled:target===ids[1]}}}};
  });
  const lookup=withActionLogin(async(environmentId:string)=>({id:appId,multi:true,environmentId}),read);
  assert.equal((await lookup(ids[0]))?.actionLogin,false);
  assert.equal((await lookup(ids[1]))?.actionLogin,true);
});

test("never accept physical object IDs as scoped relative paths",()=>{
  const target={appId,environmentId:ids[1],functionNamingMode:"environment_code",filePrefix:"env-files/"+ids[1]+"/"} as any;
  assert.equal(appFileKey(appId,"a.txt",target),"env-files/"+ids[1]+"/a.txt");
  assert.throws(()=>appFileKey(appId,"env-files/"+ids[0]+"/a.txt",target));
});

import { executeAppCronJob } from "../../src/lib/app-cron-runner.js";
import { serviceCursor } from "../../src/lib/app-environments/service-scope.js";
import { appsSupabase } from "../fixtures/apps-repository.js";

test("reject a forged job that uses an App ID with a different environment",async()=>{
  const db=appsSupabase({sharedState:{apps:[{id:appId,slug:"demo",fc_status:"live"}],app_cron_runs:[]}});
  let checked="";
  db.rpc=async(name:string)=>{checked=name;return {data:null}};
  let sent=false;
  await executeAppCronJob(db,{app_id:appId,id:ids[1],environment_id:ids[0],method:"GET",path:"/same",timeout_ms:2000} as any,
    {env:{APPS_PUBLIC_DOMAIN:"apps.test"},doFetch:async()=>{sent=true;return new Response()}});
  assert.equal(sent,false);
  assert.equal(checked,"claim_environment_cron");
});

test("cursor cannot cross an environment, listing, or SQL table",()=>{
  process.env.APP_SECRETS_ENCRYPTION_KEY=Buffer.alloc(32,8).toString("base64");
  const cursor=(environmentId:string,listing:string)=>serviceCursor({appId,environmentId} as any,listing);
  const a=cursor(ids[0],"files/");
  const token=a.encode("opaque");
  assert.equal(a.decode(token),"opaque");
  assert.throws(()=>cursor(ids[1],"files/").decode(token));
  assert.throws(()=>cursor(ids[0],"data/demo").decode(token));
  assert.throws(()=>a.decode(token+"x"));
});

import { Hono } from "hono";
import { appsRepo } from "../fixtures/apps-repository.js";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { ensureSecret } from "../../src/lib/provisioning/environment-secrets.js";
import { verifyCronSignature } from "../../src/lib/app-cron-signing.js";

Object.assign(process.env,{TEAMCLU_APP_ENVIRONMENT_PILOT_IDS:appId,ALIYUN_ACCOUNT_ID:"123",
  APPS_REGION:"cn-hangzhou",APPS_OSS_BUCKET:"archive",APPS_PUBLIC_DOMAIN:"apps.test",
  APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,8).toString("base64")});

function fixture(){
  const app={id:appId,org_id:appId,slug:"demo",app_code:"a-0123456789ab",created_by_actor_id:"actor-app-1",
    default_environment_id:ids[1],default_work_environment_id:ids[0],multi_environment_enabled_at:"now",
    function_naming_mode:"environment_code",infra_profile:null,oss_bucket:"files",storage_bytes:42};
  const state={apps:[app],app_environments:ids.map((id,i)=>({id,app_id:appId,code:i?"e-0123456789ab":"e-0123456789ac",lifecycle:"active"})),
    app_environment_migrations:[{app_id:appId,initial_environment_id:ids[0],phase:"active"}],
    app_cron_jobs:ids.map(id=>({id,app_id:appId,environment_id:id,path:"/same"})),
    app_agent_sessions:ids.map(id=>({session_id:id,app_id:appId,environment_id:id})),
    app_secret_mode:[{singleton:true,enabled:true}],app_secrets:[],app_cron_runs:[]};
  const db=appsSupabase({sharedState:state});
  const old=db.rpc.bind(db);
  const stores=ids.map(()=>({storage_bytes:0,storage_quota_bytes:0}));
  db.rpc=async(name:string,args:any)=>{
    if(name!=="environment_service") return old(name,args);
    const i=ids.indexOf(args.p_environment);
    const {id,code}=state.app_environments[i];
    Object.assign(stores[i],args.p_patch);
    const {storage_bytes,...identity}=app;
    const resources={app:identity,environmentId:id,code,initial:i===0,generation:"1",currentDeploymentId:null,bindings:[
      {purpose:"storage",resource_locator:"oss:files",external_id:"files",subpath:"env-files/"+id+"/",
        account_id:"123",region:"cn-hangzhou",generation:1,infra_profile:null,is_exclusive:true},
    ]};
    return {data:{level:"admin",projection:{...stores[i],environment_code:code},resources}};
  };
  return {db,state,stores};
}

test("Hono selects one storage prefix, quota, main session and Cron list per request",async()=>{
  const {db,state}=fixture();
  const files=new Map<string,string>();
  const repo=appsRepo(db,{appStorage:{verifyBucket:async()=>{},bucketFor:()=>"files",
    signUpload:async(_:string,key:string)=>key, signDownload:async(_:string,key:string)=>key,
    head:async(_:string,key:string)=>files.has(key)?{size:1}:null,
    list:async(_:string,prefix:string)=>({items:[...files.keys()].filter(k=>k.startsWith(prefix)).map(k=>({path:k.slice(prefix.length)})),folders:[],nextCursor:"more"}),
    remove:async(_:string,key:string)=>files.delete(key),
  }});
  const app=new Hono();
  registerApps(createHonoRouterAdapter(app,{createRepository:()=>repo,createAuthRepository:()=>({})}));
  const request=async(id:string,path:string,method="GET",json?:any)=>{
    const res=await app.request("/v1/apps/"+appId+path+(id?(path.includes("?")?"&":"?")+"appEnvironmentId="+id:""),
      {method,headers:{authorization:"Bearer test","content-type":"application/json"},body:JSON.stringify(json)});
    return {status:res.status,body:await res.json() as any};
  };
  assert.equal((await request("","/agent")).status,409);
  for(const id of ids){
    const signed=await request(id,"/storage/sign-upload","POST",{path:"same"});
    assert.equal(signed.body.url,"env-files/"+id+"/same",JSON.stringify(signed));
    files.set(signed.body.url,id);
    assert.equal((await request(id,"/agent")).body.sessionId,id);
    assert.deepEqual((await request(id,"/cron-jobs")).body.items.map((j:any)=>j.id),[id]);
  }
  assert.equal((await request(ids[1],"/storage/sign-upload","POST",{path:"same",appEnvironmentId:ids[0]})).status,400);
  const first=(await request(ids[0],"/storage/objects")).body;
  assert.deepEqual(first.items,[{path:"same"}]);
  assert.equal((await request(ids[1],"/storage/objects?after="+first.nextCursor)).status,400);
  for(const id of ids){
    const download=await request(id,"/storage/objects/"+Buffer.from("same").toString("base64url")+"/url");
    assert.equal(files.get(download.body.url),id);
  }
  assert.equal((await request(ids[1],"/storage/quota","PUT",{quotaBytes:5})).status,200);
  assert.equal((await request(ids[0],"/storage/usage")).body.quotaBytes,0);
  assert.equal((await request(ids[1],"/storage/usage")).body.quotaBytes,5);
  assert.equal(state.apps[0].storage_bytes,42);
  const old=db.rpc.bind(db);
  db.rpc=async(name:string,args:any)=>name==="caller_app_access"
    ? {data:[{level:"read",delegated:false,is_creator:false}]} : old(name,args);
  assert.equal((await request(ids[1],"/storage/quota","PUT",{quotaBytes:8})).status,200);
  assert.equal((await request(ids[1],"/storage/usage")).body.quotaBytes,8);
  db.rpc=async(name:string,args:any)=>name==="environment_service"
    ? {error:{code:"PT403"}} : old(name,args);
  assert.equal((await request(ids[1],"/storage/quota","PUT",{quotaBytes:9})).status,403);
});

test("Cron uses only the claimed path, environment signing key and serving host",async()=>{
  const {db,state}=fixture();
  for(const id of ids) await ensureSecret(db,{appId,appEnvironmentId:id,kind:"cron_signing_key"},()=>id);
  for(const {id,code} of state.app_environments){
    const job={id,environment_id:id,app_id:appId,method:"GET",path:"/same",timeout_ms:2000};
    db.rpc=async(name:string,args:any)=>{
      assert.equal(args.p_environment,id);
      if(name==="issue_cron_entry"){
        assert.notEqual(id,ids[0]);
        assert.match(args.p_digest,/^[a-f0-9]{64}$/);
        return {data:true};
      }
      if(name==="consume_environment_cron"){
        assert.equal(id,ids[0]);
        return {data:true};
      }
      assert.equal(name,"claim_environment_cron");
      return {data:{claimId:id,job,entry:{id:appId,initial_environment_id:ids[0],auth_mode:"none",app_environment_id:id,multi:true,code,function_naming_mode:"environment_code"}}};
    };
    let verified=false;
    const outcome=await executeAppCronJob(db,{...job,path:"/wrong"} as any,{doFetch:async(url,init)=>{
      assert.equal(url,"https://"+code+".apps.test/same");
      const check=(key:string)=>verifyCronSignature({key,headers:new Headers(init?.headers),method:"GET",path:"/same",body:null});
      assert.equal(new Headers(init?.headers).has("x-teamclu-cron-entry"),id!==ids[0]);
      assert.equal(check(id).ok,true);
      assert.equal(check(ids.find(x=>x!==id)!).ok,false);
      verified=true;
      return new Response();
    }});
    assert.equal(verified,true,JSON.stringify(outcome));
  }
});

test("the legacy agent roster cannot aggregate sibling Cron and storage state",async()=>{
  const caller={id:"agent-1",actor_type:"agent",display_name:"Builder"};
  const db=appsSupabase({actorRow:caller,seed:{
    apps:[{id:appId,team_id:"team-1",created_by_actor_id:"actor-app-1",slug:"demo",name:"demo",type:"data_app",visibility:"team",app_code:"a-0123456789ab",multi_environment_enabled_at:"now"}],
    sessions:[{id:ids[1],team_id:"team-1",title:"Build",app_id:appId}],
    session_participants:[{session_id:ids[1],actor_id:caller.id}],actors:[caller],agents:[{id:caller.id,visibility:"team"}],
    app_cron_jobs:[{app_id:appId,environment_id:ids[0],name:"sibling",headers:{}}]
  }});
  assert.equal((await appsRepo(db).listSessionRoster(ids[1])).appContext,null);
});

test("data and logs use the selected physical reader and verified FC ID",async()=>{
  Object.assign(process.env,{APPS_FC_ROUTE_DOMAIN:"origins.test",APPS_RDS_INSTANCE_ID:"instance",APPS_DB_ADMIN_URL:"postgres://db.test/demo"});
  const {db,state}=fixture();
  const rpc=db.rpc.bind(db);
  let replacement=false;
  let missingReader=false;
  db.rpc=async(name:string,args:any)=>{
    const result=await rpc(name,args);
    if(name!=="environment_service") return result;
    const {resources,projection}=result.data;
    const {code,environmentId:id}=resources;
    const database="instance/tc_org_"+appId.replaceAll("-","");
    const schema="env_"+id.replaceAll("-","");
    Object.assign(resources.app,{fc_function_name:code});
    Object.assign(projection,{fc_function_name:code,fc_status:"live",fc_endpoint:"http://"+code+".origins.test"});
    const bind=(purpose:string,external_id:string,subpath="",evidence:any={version:"db.test:5432/db.test:5432"})=>({
      ...resources.bindings[0],purpose,external_id,subpath,evidence,resource_locator:purpose+":"+external_id,
    });
    resources.currentDeploymentId=id;
    resources.bindings.push(bind("function_address",code),bind("function",id,"",{functionName:code}),
      bind("log","project/store",code),bind("database",database,schema),bind("schema",database+"/"+schema),
      bind("role","instance/"+schema));
    if(!missingReader) resources.bindings.push(bind("role","instance/env_sql_"+id.replaceAll("-","")));
    return result;
  };
  Object.assign(state.apps[0],{type:"data_app"});
  const repo=appsRepo(db,{
    appLogDestination:{project:"project",logstore:"store"},
    appLogs:async({functionName}:any)=>({items:[functionName]}),
    readAppFunction:async(fn:string)=>({functionName:fn,functionArn:"acs:fc:cn-hangzhou:123:functions/"+fn,
      functionId:replacement?"other":state.app_environments.find(e=>e.code===fn)!.id}),
  });
  for(const {id,code} of state.app_environments){
    const api=repo.withAppEnvironment(id);
    assert.deepEqual((await api.getAppLogs(appId)).items,[code]);
    const data=await api.resolveAppDataTarget(appId,"write");
    assert.equal(data.target.resources.schema,"env_"+id.replaceAll("-",""));
    assert.equal(data.target.resources.reader,"env_sql_"+id.replaceAll("-",""));
  }
  replacement=true;
  await assert.rejects(repo.withAppEnvironment(ids[1]).getAppLogs(appId),{code:"app_environment_unavailable"});
  missingReader=true;
  await assert.rejects(repo.withAppEnvironment(ids[1]).resolveAppDataTarget(appId,"write"),{code:"app_environment_unavailable"});
});

test("single A1 lists Cron rows whose FK backfill was deferred by a freeze", async () => {
  const {db,state}=fixture();
  Object.assign(state.apps[0],{multi_environment_enabled_at:null,default_environment_id:ids[0]});
  state.app_environments.pop();
  state.app_cron_jobs.pop();
  Object.assign(state.app_cron_jobs[0],{environment_id:null});
  Object.assign(state,{app_cron_runs:[{id:"run",app_id:appId,job_id:ids[0],environment_id:null}]});
  const repo=appsRepo(db);
  assert.equal((await repo.listAppCronJobs(appId))?.length,1);
  assert.equal((await repo.listAppCronRuns(appId,ids[0],10))?.length,1);
});

test("auth PATCH carries the exact read revision, rejects stale writes without retry", async () => {
  const {db,stores}=fixture();
  Object.assign(stores[1],{auth_scope:"all",auth_rules:[{path:"/private",auth:"required"}],auth_mode:"platform"});
  const rpc=db.rpc.bind(db);
  const patches:unknown[]=[];
  db.rpc=async(name:string,args:any)=>{
    if(name!=="environment_service") return rpc(name,args);
    if(args.p_patch){
      patches.push(args.p_patch);
      return {error:{code:"PT409",message:"auth_revision_conflict"}};
    }
    const result=await rpc(name,args);
    result.data.authRevision="9007199254740993";
    return result;
  };
  const api=appsRepo(db).withAppEnvironment(ids[1]);
  await assert.rejects(api.updateApp(appId,{authScope:"paths"}),{statusCode:409});
  assert.deepEqual(patches,[{auth_scope:"paths",expected_auth_revision:"9007199254740993"}]);
});

test("auth PATCH fails closed when the snapshot has no revision", async () => {
  const {db,stores}=fixture();
  const api=appsRepo(db).withAppEnvironment(ids[1]);
  await assert.rejects(api.updateApp(appId,{authScope:"all"}),{statusCode:503});
  assert.equal(Object.hasOwn(stores[1],"auth_scope"),false);
});
