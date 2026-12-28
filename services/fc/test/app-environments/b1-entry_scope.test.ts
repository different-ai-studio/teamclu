import test from "node:test";
import assert from "node:assert/strict";
import { mintAppSession, verifyAppSession, mintAuthCode, consumeAuthCode } from "../../src/lib/apps-auth-session.js";
import { buildAppActionEnv, buildAppStorageEnv } from "../../src/lib/provisioning/app-deploy.js";

process.env.APPS_AUTH_SESSION_SECRET = "test-only-app-entry-secret-at-least-32-characters";
const appId = "188fea38-2222-4333-8444-555555555555";
const initialEnvironmentId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const entry = { environmentId, initialEnvironmentId, sessionVersion: "0" };
const user = { appId, sub: "member", email: "member@example.test" };
const redirect = "https://e-0123456789ab.apps.test";

test("session and callback bind the immutable id, audience and session version", async () => {
  const {token} = await mintAppSession({ ...user, ...entry });
  assert.ok(await verifyAppSession(token, appId, entry));
  const code = await mintAuthCode({ ...user, ...entry, redirect });
  assert.equal(await verifyAppSession(code.token, appId, entry), null);
  for (const wrong of [{...entry, environmentId: initialEnvironmentId}, {...entry, environmentId:"rebuilt"}, {...entry, sessionVersion:"1"}]) {
    assert.equal(await verifyAppSession(token, appId, wrong), null);
    assert.equal(await consumeAuthCode(code.token, {appId, redirect, ...wrong}), null);
  }
  assert.ok(await consumeAuthCode(code.token, {appId, redirect, ...entry}));
  const legacy = await mintAppSession(user);
  assert.equal(await verifyAppSession(legacy.token, appId, entry), null);
  assert.ok(await verifyAppSession(legacy.token, appId, {...entry, environmentId: initialEnvironmentId}));
});

test("injected callbacks include app and environment", () => {
  const input = {appId, appEnvironmentId:environmentId, token:"example",cloudApiUrl:"https://api.test"};
  const root = input.cloudApiUrl + "/v1/apps/" + appId + "/environments/" + environmentId;
  assert.equal(buildAppActionEnv(input).TEAMCLU_ACTION_URL,root+"/server-actions");
  assert.equal(buildAppStorageEnv({...input, bucket:"files", prefix:"test/", region:"region", endpoint:"endpoint"}).TEAMCLU_STORAGE_STS_URL,root+"/storage/sts");
});

import { Hono } from "hono";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeSupabaseVanityLookup, proxyToApp } from "../../src/lib/apps-vanity.js";
import { makeSupabaseLoginAppLookup } from "../../src/lib/apps-login-service.js";
import { applyAuthGate } from "../../src/lib/apps-auth-gate.js";
import { APP_COOKIE, APP_AUTH_LOGOUT_PATH, APP_AUTH_CALLBACK_PATH, mintLoginState, verifyLoginState, matchesEntry } from "../../src/lib/apps-auth-session.js";
import { ensureSecret } from "../../src/lib/provisioning/environment-secrets.js";
import { originJwks, signOriginToken } from "../../src/lib/apps-origin-auth.js";
import { jwtVerify } from "jose";

const code = "e-0123456789ab";
const env = { APPS_PUBLIC_DOMAIN:"apps.test", LOGIN_DOMAIN:"login.test" };
Object.assign(process.env, { ALIYUN_ACCOUNT_ID:"123", APPS_REGION:"cn-hangzhou", APPS_OSS_BUCKET:"archive",
  APP_SECRETS_ENCRYPTION_KEY:Buffer.alloc(32,7).toString("base64") });

function fixture() {
  const app = { id:appId, slug:"demo", app_code:"a-0123456789ab", uses_app_code_domain:true,
    auth_mode:"none", function_naming_mode:"app_code", multi_environment_enabled_at:"now",
    custom_domain:"example.test", custom_domain_verified_at:"verified", default_environment_id:environmentId,
    org_id:appId, infra_profile:null, oss_bucket:"files", storage_quota_bytes:0 };
  const sharedState = { apps:[app], app_environment_migrations:[{app_id:appId, phase:"active", initial_environment_id:initialEnvironmentId}],
    app_environments:[{id:environmentId,app_id:appId,code,lifecycle:"active"},
      {id:initialEnvironmentId,app_id:appId,code:"e-0123456789ac",lifecycle:"active"}],
    app_secret_mode:[{singleton:true,enabled:true}],app_secrets:[] };
  const db = appsSupabase({sharedState});
  const flags = {member:true,live:true};
  const loggedOut = new Set<string>();
  const secondary = {...app, function_naming_mode:"environment_code", fc_function_name:code, custom_domain:null, custom_domain_verified_at:null};
  db.rpc = async (name:string, args:any) => {
    if (name === "entry_session_active") {
      if (args.p_logout) loggedOut.add(args.p_session);
      return {data:!loggedOut.has(args.p_session)};
    }
    if (name === "read_app_environment_resources") {
      assert.equal(args.p_environment,environmentId);
      const base = { account_id:"123",region:"cn-hangzhou",generation:1,infra_profile:null,is_exclusive:true,subpath:"" };
      return {data:{app:secondary,environmentId,initial:false,code,generation:1,currentDeploymentId:appId,bindings:[
        {...base,purpose:"function",resource_locator:"function:one",external_id:"one",evidence:{functionName:code}},
        {...base,purpose:"function_address",resource_locator:"function_address:"+code,external_id:code},
        {...base,purpose:"storage",resource_locator:"oss:files",external_id:"files",subpath:"env-files/"+environmentId+"/"},
      ]}};
    }
    if (name==="scoped_post_app_server_action" || name==="scoped_get_app_server_action") {
      assert.equal(args.p_environment,environmentId);
      const action={id:appId,status:"queued"};
      return {data:name.includes("post") ? {outcome:"created",action} : action};
    }
    assert.equal(name,"runtime_entry");
    const id = args.p_environment ?? initialEnvironmentId;
    if (!flags.live || args.p_user && !flags.member) return {data:null};
    return {data:{...(id===environmentId ? secondary : app), app_environment_id:id,initial_environment_id:initialEnvironmentId,
      session_version:"0",multi:true,code:id===environmentId ? code : "e-0123456789ac",fc_endpoint:"https://origin.test",fc_status:"live"}};
  };
  return {db,flags};
}

test("login and host lookup agree, including aliases, current grants, logout and no fallback after removal", async () => {
  const {db,flags}=fixture();
  const lookup=makeSupabaseVanityLookup(()=>db,env);
  const target=await lookup(new URL(redirect).host);
  assert.equal(target?.environmentId,environmentId);
  assert.equal(target?.authMode,"platform");
  assert.equal((await makeSupabaseLoginAppLookup(()=>db)(appId,code))?.environmentId,environmentId);
  const old=await mintAppSession(user);
  for(const name of ["demo-188fea38.apps.test","a-0123456789ab.apps.test","example.test"]){
    const first=await lookup(name);
    assert.equal(first?.environmentId,initialEnvironmentId);
    assert.equal(first?.authMode,"none");
    assert.ok(await verifyAppSession(old.token,appId,first!));
  }
  const deps={env,resolveRoleIdentities:async()=>[],resolveVisitorRoles:async()=>[]};
  const gate=(url:string,token=old.token)=>applyAuthGate(new Request(url,{headers:{cookie:APP_COOKIE+"="+token}}),target!,deps);
  assert.equal((await gate(redirect)).response?.status,302);
  assert.equal((await gate("https://example.test")).response?.status,404);
  const {token}=await mintAuthCode({...user,...entry,redirect});
  const callback=await gate(redirect+APP_AUTH_CALLBACK_PATH+"?code="+token);
  const cookie=callback.response?.headers.get("set-cookie")?.split(";")[0].split("=")[1];
  assert.ok(cookie);
  assert.equal((await gate(redirect,cookie)).identity?.userId,user.sub);
  flags.member=false;
  assert.equal((await gate(redirect,cookie)).response?.status,403);
  const denied=await mintAuthCode({...user,...entry,redirect});
  assert.equal((await gate(redirect+APP_AUTH_CALLBACK_PATH+"?code="+denied.token)).response?.status,403);
  flags.member=true;
  await gate(redirect+APP_AUTH_LOGOUT_PATH,cookie);
  assert.equal((await gate(redirect,cookie)).response?.status,302);
  const state=await mintLoginState({...entry,appId,redirect,next:"/",provider:"google",state:"nonce",codeVerifier:"pkce"});
  assert.equal(matchesEntry((await verifyLoginState(state.token))!,{...entry,environmentId:"new"}),false);
  flags.live=false;
  assert.equal(await lookup(new URL(redirect).host),null);
  assert.equal(await lookup("example.test"),null);
});

test("Hono runtime routes reject swapped tokens, scope overrides and stale identities before touching shared actions",async()=>{
  const {db,flags}=fixture();
  for(const id of [initialEnvironmentId,environmentId]) for(const kind of ["storage_token","action_token"]) {
    await ensureSecret(db,{appId,appEnvironmentId:id,kind},()=>id+kind);
  }
  const repo=appsRepo(db,{appStorage:{verifyBucket:async()=>{},bucketFor:()=>"files",
    assume:async(_app:any,_args:any,r:any)=>({prefix:r.filePrefix})}});
  const app=new Hono();
  registerApps(createHonoRouterAdapter(app,{createRepository:()=>assert.fail(),createSystemRepository:()=>repo,createAuthRepository:()=>({})}));
  const request=(endpoint:string,token:string,explicit=true)=>app.request("/v1/apps/"+appId+(explicit?"/environments/"+environmentId:"")+"/"+endpoint,{
    method:endpoint.includes("server-actions/")?"GET":"POST",
    headers:{authorization:"Bearer "+token,"x-teamclu-app-environment-id":initialEnvironmentId,"content-type":"application/json"},
    ...(endpoint.includes("server-actions/")?{}:{body:JSON.stringify({name:"test",clientId:"same"})}),
  });
  for(const endpoint of ["storage/sts","server-actions","server-actions/"+appId]){
    const kind=endpoint==="storage/sts"?"storage_token":"action_token";
    assert.equal((await request(endpoint,initialEnvironmentId+kind)).status,401);
    assert.equal((await request(endpoint,environmentId+kind,false)).status,401);
    assert.equal((await request(endpoint+"?appEnvironmentId="+environmentId,environmentId+kind)).status,400);
    const valid=await request(endpoint,environmentId+kind);
    if(kind==="storage_token") assert.deepEqual(await valid.json(),{prefix:"env-files/"+environmentId+"/"});
    else assert.equal(valid.status,endpoint==="server-actions"?202:200);
    flags.live=false;
    assert.equal((await request(endpoint,environmentId+kind)).status,401);
    flags.live=true;
  }
});

test("secondary FC origin key is isolated and proxy strips untrusted environment headers",async()=>{
  const config={activeKey:{version:"v1",masterKey:Buffer.alloc(32,1)},routeDomain:"origins.test"};
  const target={appId,slug:"demo",originEnvironmentId:environmentId,environmentCode:code,functionNamingMode:"environment_code" as const};
  const token=await signOriginToken(config,target,code+".origins.test");
  const verify=(id?:string)=>jwtVerify(token,Buffer.from(originJwks(config,appId,id).keys[0].k,"base64url"));
  await verify(environmentId);
  await assert.rejects(verify());
  const req=new Request(redirect,{headers:{cookie:APP_COOKIE+"=private; business=value","x-teamclu-app-environment-id":initialEnvironmentId}});
  const proxy=(endpoint:string)=>proxyToApp(req,endpoint,async(_,init)=>{
    assert.equal(new Headers(init?.headers).get("x-teamclu-app-environment-id"),null);
    assert.equal(new Headers(init?.headers).get("cookie"),"business=value");
    return new Response("ok");
  },null,{target,config});
  assert.equal((await proxy("https://wrong.fcapp.run")).status,503);
  assert.equal((await proxy("https://"+code+".origins.test")).status,200);
});
