import { test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_FULL_COLUMNS, mapSessionFull } from "../../src/lib/supabase-repo/shared.js";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";

const appId = "10000000-0000-4000-8000-000000000001";
const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
const sessionId = "20000000-0000-4000-8000-000000000002";
const bindingRevision = "9007199254740993";
const request = {appEnvironmentId,expectedBindingRevision:bindingRevision};
const binding = {appId,sessionId,appEnvironmentId,branch:"main",repositoryId:"github:31",bindingRevision};

test("session detail selects and projects the linked app, including explicit null", () => {
  assert.ok(SESSION_FULL_COLUMNS.split(", ").includes("app_id"));
  assert.equal(mapSessionFull({id:sessionId, app_id:appId}).appId,appId);
  assert.equal(mapSessionFull({id:sessionId, app_id:null}).appId,null);
});

test("only explicit PUT can pin, GET never takes a target", async () => {
  const api = new Hono();
  const calls = [];
  const repository = {
    async appWorkBinding(...args) { calls.push(args); return args[2] ? binding : null; },
  };
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const call = (body?:object, query="") => api.request("/v1/apps/"+appId+"/sessions/"+sessionId+"/work-binding"+query, {
    method:body ? "PUT" : "GET", headers:{authorization:"Bearer fixture","content-type":"application/json"},
    body:JSON.stringify(body),
  });
  const duplicate = await api.request("/v1/apps/"+appId+"/sessions/"+sessionId+"/work-binding", {
    method:"PUT", headers:{authorization:"Bearer fixture","content-type":"application/json"},
    body:'{"appEnvironmentId":"'+appId+'",'+JSON.stringify(request).slice(1),
  });
  assert.equal(duplicate.status,400);
  assert.equal((await call({})).status,409);
  for (const invalid of [{appEnvironmentId},{...request,branch:"main"},{...request,expectedBindingRevision:1}])
    assert.equal((await call(invalid)).status,400);
  for (const body of [undefined,request]) assert.equal((await call(body,"?appEnvironmentId="+appEnvironmentId)).status,400);
  assert.deepEqual(await (await call(request)).json(),binding);
  assert.equal(await (await call()).json(),null);
  assert.deepEqual(calls,[[appId,sessionId,request],[appId,sessionId]]);
});

test("only verified source reaches the write, restore revalidates without pinning HEAD", async () => {
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  let stored = null;
  let head = "a".repeat(40);
  let repositoryId = binding.repositoryId;
  let denied = false;
  const repo = makeEnvironmentManagementRepo({
    getCurrentUser:async()=>({data:{user:{id:"caller"}}}),
    serviceRoleClient:async()=>({ async rpc(name,args) {
      if (name === "read_app_environment_source")
        return {data:{...binding,remote:{remoteUrl:"https://github.com/test/repo.git"}}};
      assert.equal(name,"app_work_binding");
      assert.equal(args.p_user,"caller");
      assert.equal(args.p_session,sessionId);
      if (denied) return {error:{code:"PT403"}};
      if (args.p_source) {
        assert.deepEqual(args.p_source,{branch:"main",bindingRevision,repositoryId:binding.repositoryId});
        stored = binding;
      }
      return {data:stored};
    }}),
    forge:{environmentBranches:async()=>({
      repositoryId:async()=>repositoryId, head:async()=>head, tree:async()=>"b".repeat(40), create:async()=>{},
    })},
  });
  assert.equal(await repo.appWorkBinding(appId,sessionId),null);
  await assert.rejects(repo.appWorkBinding(appId,sessionId,{...request,expectedBindingRevision:"0"}),{statusCode:409});
  assert.equal(stored,null);
  assert.deepEqual(await repo.appWorkBinding(appId,sessionId,request),binding);
  head = "c".repeat(40);
  assert.deepEqual(await repo.appWorkBinding(appId,sessionId),binding);
  repositoryId = "github:32";
  await assert.rejects(repo.appWorkBinding(appId,sessionId),{statusCode:409});
  denied = true;
  await assert.rejects(repo.appWorkBinding(appId,sessionId),{statusCode:403});
});
