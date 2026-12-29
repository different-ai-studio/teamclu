import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";

test("recycle bin requires pilot and verified caller, refuses selectors and never caches metadata", async t => {
  const appId = "10000000-0000-4000-8000-000000000001";
  const api = new Hono();
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  });
  const calls: unknown[] = [];
  let userId = "";
  let error: {code: string} | null = null;
  const repository = makeEnvironmentManagementRepo({
    getCurrentUser: async () => ({data:{ user:{id:userId} }}),
    serviceRoleClient: async () => ({rpc: async (name: string, args: object) => {
      calls.push({name, args});
      return {data:{items:[],atCapacity:true}, error};
    }}),
    forge: {},
  });
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const read = (query = "") => api.request(`/v1/apps/${appId}/environment-recycle-bin${query}`,
    { headers:{authorization:"Bearer fixture"} });
  delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  assert.equal((await read()).status,401);
  userId = "verified";
  assert.equal((await read()).status,404);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  assert.equal((await read("?userId=forged")).status,400);
  const response = await read();
  assert.equal(response.status,200);
  assert.match(response.headers.get("cache-control") ?? "",/no-store/);
  assert.deepEqual(await response.json(),{appId,items:[],atCapacity:true});
  assert.deepEqual(calls,[{name:"environment_recycle_bin",args:{p_app:appId,p_user:userId}}]);
  error = {code:"PT403"};
  assert.equal((await read()).status,403);
  error = {code:"PT404"};
  assert.equal((await read()).status,404);
});
