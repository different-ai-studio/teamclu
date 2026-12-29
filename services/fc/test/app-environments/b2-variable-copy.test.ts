import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";

test("variable copy authenticates both IDs and sends only the exact reviewed version to one RPC", async t => {
  const app = "10000000-0000-4000-8000-000000000001";
  const source = "10000000-0000-4000-8000-000000000002";
  const target = "10000000-0000-4000-8000-000000000003";
  const version = "2026-01-02T03:04:05.123456+00:00";
  const api = new Hono();
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  });
  const calls: unknown[] = [];
  let error: {code: string} | null = null;
  const repository = makeEnvironmentManagementRepo({
    getCurrentUser: async () => ({data:{ user:{id:"verified"} }}),
    serviceRoleClient: async () => ({rpc: async (name: string, args: object) => {
      calls.push({name, args});
      return {data: "p_target" in args && args.p_target ? {copied:true} : {items:[{key:"COLOR",version}]}, error};
    }}),
    forge: {},
  });
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const headers = {authorization:"Bearer fixture","content-type":"application/json"};
  const root = `/v1/apps/${app}/environments/`;
  const send = (extra = {}, query = "") => api.request(root+target+"/env/COLOR/copy"+query,
    { method:"POST", headers, body:JSON.stringify({sourceAppEnvironmentId:source,version,...extra}) });
  delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  assert.equal((await send()).status,404);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = app;
  assert.equal((await send({value:"unsafe"})).status,400);
  assert.equal((await send({},"?appEnvironmentId="+target)).status,400);
  assert.equal((await send({sourceAppEnvironmentId:target})).status,400);
  const list = await api.request(root+source+"/variable-copy-candidates",{headers});
  assert.deepEqual(await list.json(),{items:[{key:"COLOR",version}]});
  assert.deepEqual(await (await send()).json(),{copied:true});
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{name:"copy_environment_variable",args:{p_app:app,p_user:"verified",
    p_source:source,p_target:target,p_version:version,p_key:"COLOR"}});
  error = {code:"PT409"};
  assert.equal((await send()).status,409);
});
