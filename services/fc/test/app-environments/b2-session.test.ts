import { test } from "node:test";
import assert from "node:assert/strict";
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
  assert.equal((await call({})).status,409);
  for (const invalid of [{appEnvironmentId},{...request,branch:"main"},{...request,expectedBindingRevision:1}])
    assert.equal((await call(invalid)).status,400);
  for (const body of [undefined,request]) assert.equal((await call(body,"?appEnvironmentId="+appEnvironmentId)).status,400);
  assert.deepEqual(await (await call(request)).json(),binding);
  assert.equal(await (await call()).json(),null);
  assert.deepEqual(calls,[[appId,sessionId,request],[appId,sessionId]]);
});
