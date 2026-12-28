import { makeGiteaForge } from "../../src/lib/forge/index.js";
import { makeDeployKeyExpirySweep } from "../../src/lib/forge/gitea/deploy-key-expiry.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeAppsRepo } from "../../src/lib/app-platform/service/apps.js";
import { readAppGitAccess } from "../../src/lib/forge/app-git-access.js";
import { appsRepo, appsSupabase, fakeGitea } from "../fixtures/apps-repository.js";

const appId = "10000000-0000-4000-8000-000000000001";
const environment = "30000000-0000-4000-8000-000000000003";
const confirmation = { operationId: "40000000-0000-4000-8000-000000000004", revision: "a".repeat(64) };
const receipt = { ...confirmation, lifecycle: "recycled", deletedAt: "2026-01-01T00:00:00Z", purgeAfter: "2026-01-31T00:00:00Z" };

test("only path targets reach the authenticated recycling transaction, including whole-app DELETE", async t => {
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  });
  delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  const calls: unknown[] = [];
  const sync: unknown[] = [];
  const api = new Hono();
  const repo = makeAppsRepo({
    getCurrentUser: async () => ({ data: { user: { id: "verified" } } }),
    forge: { appAccessChanged: async (id: string, batch?: string) => sync.push([id,batch]) },
    serviceRoleClient: async () => ({rpc: async (name: string, args: any) => {
      calls.push([name, args]);
      return { data: args.p_action === "restore" ? {...receipt,lifecycle:"active",deletedAt:null,purgeAfter:null}
        : {...receipt,lifecycle:args.p_action === "delete" ? "recycled" : "purging"} };
    }}),
  });
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repo, createAuthRepository: () => ({}) }));
  const call = (path: string, body?: unknown, method = "POST") => api.request("/v1/apps/" + appId + path, {
    method, headers: { authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const path = "/environments/" + environment;
  assert.equal((await call(path + "/restore")).status, 404);
  assert.equal(calls.length, 0);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  assert.equal((await call("?environmentId=" + environment, undefined, "DELETE")).status, 400);
  for (const prefix of [path, ""]) {
    for (const suffix of ["", "/restore", "/purge"]) {
      const method = suffix ? "POST" : "DELETE";
      const body = suffix === "/purge" ? confirmation : {};
      for (const key of ["gatewayEnvironmentId", "environmentId", "appEnvironmentId", "unexpected"]) {
        const before = calls.length;
        assert.equal((await call(prefix + suffix + "?" + key + "=" + environment, body, method)).status, 400);
        assert.equal((await call(prefix + suffix, {...body, [key]:environment}, method)).status, 400);
        assert.equal(calls.length, before);
      }
    }
    const result = await call(prefix, undefined, "DELETE");
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), receipt);
    assert.deepEqual(calls.at(-1), ["environment_recycle", { p_user:"verified",p_app:appId,
      p_environment:prefix ? environment : null,p_action:"delete",p_input:{} }]);
    assert.equal((await call(prefix + "/restore")).status, 200);
    assert.equal((await call(prefix + "/restore?environmentId=" + environment)).status, 400);
    for (const invalid of [{}, {...confirmation, appEnvironmentId:environment}, {...confirmation,revision:1}]) {
      assert.equal((await call(prefix + "/purge", invalid)).status, 400);
    }
    assert.equal((await call(prefix + "/purge", confirmation)).status, 200);
    assert.deepEqual(calls.at(-1), ["environment_recycle", { p_user:"verified",p_app:appId,
      p_environment:prefix ? environment : null,p_action:"purge",p_input:confirmation }]);
  }
  assert.equal(calls.length, 6);
  assert.deepEqual(sync, [[appId,confirmation.operationId],[appId,undefined]]);
});

test("recycled repository denies even creator Git access", async () => {
  const app = {id:appId, created_by_user_id:"u", created_by_actor_id:"x", team_id:"t", name:"fixture", recycle_batch_id:null as string|null};
  const actor = {id:"x",team_id:"t",actor_type:"member",user_id:"u"};
  const db = appsSupabase({actorRow:actor, sharedState:{apps:[app],actors:[actor]}});
  assert.equal((await readAppGitAccess(db,appId,"u"))?.permission,"admin");
  app.recycle_batch_id = confirmation.operationId;
  assert.equal(await readAppGitAccess(db,appId,"u"), null);
});

test("the agent credential fallback cannot bypass the recycled-app policy via service role", async () => {
  const app = { id:appId, team_id:"team", created_by_actor_id:"creator", visibility:"personal", recycle_batch_id:null as string|null };
  const actorRow = {id:"agent",actor_type:"agent"};
  const repo = appsRepo(appsSupabase({actorRow}), {
    createServiceRoleClient: () => appsSupabase({seed:{apps:[app]},actorRow}),
  });
  assert.equal((await repo.resolveAppGitCredentialActor(appId))?.actorId, "agent");
  app.recycle_batch_id = confirmation.operationId;
  assert.equal(await repo.resolveAppGitCredentialActor(appId), null);
});

const hosted = {id:appId, git_auth_kind:"gitea_deploy_key", git_remote_url:"git@gitea.example:teamclaw-apps/tc-app-" + appId + ".git",
  team_id:"team", created_by_actor_id:"actor-app-1", multi_environment_enabled_at:"2026-01-01"};
test("whole recycle immediately removes all JIT keys with account auth off and retries failed removal on heartbeat", async () => {
  const batch = confirmation.operationId;
  const app = {...hosted, recycle_batch_id:batch};
  const db = appsSupabase({sharedState:{apps:[app],app_recycle_batches:[{id:batch,app_id:appId,state:"recycled",git_freeze_pending:true}]}});
  const keys = new Map([[1,"jit-owner-" + Date.now() + "-nonce"], [2,"operator"], [3,"jit-agent-" + Date.now() + "-nonce"]]);
  let fail = true;
  let ack = false;
  const admin = {...db, rpc: async (name:string, input:any) => {
    assert.equal(name,"confirm_recycle_git_freeze");
    assert.deepEqual(input,{p_app:appId,p_batch:batch,p_provider:"https://gitea.example",p_repository:"41",p_confirm:input.p_confirm});
    if (input.p_confirm) ack = true;
    return {data:true};
  }};
  const gitea = fakeGitea({
    freezeIdentity: async () => ({provider:"https://gitea.example",repository:"41"}),
    listAllDeployKeys: async () => Array.from(keys, ([id,title]) => ({id,title})),
    deleteDeployKey: async (_:string,id:number) => {
      if (fail && id===3) throw Error("offline");
      keys.delete(id);
    },
  });
  const forge = makeGiteaForge({gitea,accountAuth:false})({serviceRoleClient:async()=>admin});
  await assert.rejects(forge.appAccessChanged(appId,batch), { statusCode:503 });
  assert.equal(ack,false);
  assert.deepEqual([...keys.keys()],[2,3]);
  fail=false;
  const sweep = makeDeployKeyExpirySweep({gitea,listApps:async()=>[{...hosted,recycleBatchId:batch}]});
  await sweep(admin,Date.now()+5000);
  assert.equal(ack,true);
  assert.deepEqual([...keys.keys()],[2]);
  keys.set(4,"jit-new-" + Date.now() + "-nonce");
  app.recycle_batch_id = "another-batch";
  await sweep(admin,Date.now()+5000);
  assert.ok(keys.has(4),"delayed sweep cannot remove another generation's key");
});

test("inflight issuance never returns a key across recycle or recycle and restore", async () => {
  for (const restored of [false,true]) {
    const app = {...hosted, recycle_batch_id:null as string|null,git_credential_epoch:null as string|null};
    let deleted = 0;
    const gitea = fakeGitea({
      createDeployKey: async () => {
        app.recycle_batch_id = restored ? null : confirmation.operationId;
        app.git_credential_epoch = confirmation.operationId;
        return {id:77};
      },
      deleteDeployKey: async (_:string,id:number) => {deleted=id;},
    });
    const repo = appsRepo(appsSupabase({seed:{apps:[app]},projectSelects:true}),{gitea,giteaAccountAuth:false});
    const result = await repo.getAppGitCredential(appId);
    assert.equal(deleted,77);
    assert.equal(result,null);
  }
});

test("failed or malformed repository inventory is never a successful empty freeze", async () => {
  const { makeGiteaClient } = await import("../../src/lib/forge/gitea/client.js");
  for (const [status, response] of [[404,{}],[200,{}],[200,[{ title:"jit-1" }]]] as const) {
    const client = makeGiteaClient({url:"https://fixture.invalid",owner:"fixture",token:"fixture",
      fetch: async () => Response.json(response,{status})});
    await assert.rejects(client.listAllDeployKeys(appId,AbortSignal.timeout(1000)));
  }
});

test("the freeze records the provider and private numeric ID before removing any key", async () => {
  const { makeGiteaClient } = await import("../../src/lib/forge/gitea/client.js");
  const { freezeDeployKeys } = await import("../../src/lib/forge/gitea/deploy-key-expiry.js");
  const calls:string[]=[];
  let id=41;
  const repo=makeGiteaClient({url:"https://fixture.invalid/",owner:"fixture",token:"fixture",fetch:async(url,init)=>{
    if (init?.method==="DELETE"){calls.push("delete");id=42;return new Response(null,{status:204});}
    if(String(url).includes("/keys?"))return Response.json(id===41?[{id:7,title:"jit-owner-"+Date.now()+"-nonce"}]:[]);
    return Response.json({full_name:"fixture/tc-app-"+appId,id,owner:{login:"fixture"},private:true,permissions:{admin:true}});
  }});
  const db=appsSupabase({seed:{apps:[{...hosted,recycle_batch_id:confirmation.operationId}]}});
  const admin={...db,rpc:async(_:string,input:any)=>{
    assert.equal(input.p_provider,"https://fixture.invalid");
    assert.equal(input.p_repository,"41");
    calls.push(input.p_confirm?"confirmed":"reserved");
    return {data:true};
  }};
  await assert.rejects(freezeDeployKeys(admin,repo,appId,confirmation.operationId,AbortSignal.timeout(1000)));
  assert.deepEqual(calls,["reserved","delete"]);
});

test("heartbeat skips already frozen and purging repositories", async () => {
  let touched = false;
  const gitea = fakeGitea({freezeIdentity:async()=>{ touched=true; throw Error("unreachable"); }});
  const sweep = makeDeployKeyExpirySweep({gitea,listApps:async()=>[{...hosted,recycleBatchId:confirmation.operationId}]});
  for (const state of ["recycled","purging"]) {
    const db = appsSupabase({sharedState:{app_recycle_batches:[{id:confirmation.operationId,app_id:appId,state,git_freeze_pending:false}]}});
    assert.deepEqual(await sweep(db,Date.now()+5000),{scanned:1,revoked:0,failed:0});
    assert.equal(touched,false);
  }
});
