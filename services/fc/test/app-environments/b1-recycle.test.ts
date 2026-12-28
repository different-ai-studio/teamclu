import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeAppsRepo } from "../../src/lib/app-platform/service/apps.js";
import { readAppGitAccess } from "../../src/lib/forge/app-git-access.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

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
  const sync: string[] = [];
  const api = new Hono();
  const repo = makeAppsRepo({
    getCurrentUser: async () => ({ data: { user: { id: "verified" } } }),
    forge: { appAccessChanged: async (id: string) => sync.push(id) },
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
  assert.deepEqual(sync, [appId,appId]);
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
