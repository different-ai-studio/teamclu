import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

const appId = "10000000-0000-4000-8000-000000000001";
const hidden = "20000000-0000-4000-8000-000000000002";
const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
const now = "2026-12-29T00:00:00Z";
const item = { appEnvironmentId, code: "test", name: "Test", branch: null,
  bindingRevision: "9007199254740993", lifecycle: "active" };

function fixture(enabled: boolean, level = "admin", remote = "https://git.example.com/team/project.git") {
  const db = appsSupabase({ calls: [], actorRow: { id: "actor-app-1" }, sharedState: {
    apps: [{ id: appId, team_id: "team-1", name: "Sample", slug: "sample", app_code: "a-k7m2q9vx4n8p",
      type: "static", provision_status: "ready", git_remote_url: remote, git_auth_kind: "gitea_deploy_key", created_by_actor_id: "owner", created_at: now, updated_at: now,
      default_environment_id: enabled ? hidden : appEnvironmentId, default_work_environment_id: enabled ? hidden : appEnvironmentId,
      multi_environment_enabled_at: enabled ? now : null, fc_endpoint: "https://hidden.invalid" }],
    app_environments: [{ id: appEnvironmentId, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: appEnvironmentId, phase: "active" }],
    app_member_access: [{ app_id: appId, member_id: "actor-app-1", permission_level: level }],
    app_environment_permissions: [],
  } });
  const repository = appsRepo(db);
  const api = new Hono();
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  return (suffix: string) => api.request("/v1/apps" + suffix, { headers: { authorization: "Bearer fixture" } });
}

test("multi survives a single visible environment and pilot removal, with neither default disclosed", async () => {
  const get = fixture(true);
  const page = await (await get("?teamId=team-1")).json() as { items: { environmentMode: string }[] };
  assert.equal(page.items[0].environmentMode, "multi");
  assert.doesNotMatch(JSON.stringify(page), /20000000-|hidden.invalid/);
  const missing = await get("/" + appId);
  assert.equal(missing.status, 409);
  assert.match(await missing.text(), /app_environment_required/);
  const path = "/" + appId + "?appEnvironmentId=";
  assert.equal((await get(path + hidden)).status, 404);
  assert.equal((await get(path + appEnvironmentId + "&appEnvironmentId=" + appEnvironmentId)).status, 400);
  const detail = await (await get(path + appEnvironmentId)).json() as Record<string, unknown>;
  assert.equal(detail.appEnvironmentId, appEnvironmentId);
  assert.equal(detail.environmentMode, "multi");
});

test("legacy stays readable without a target and pilot capability comes from the server", async t => {
  const previous = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (previous === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = previous;
  });
  const get = fixture(false);
  for (const mode of ["legacy", "pilot"]) {
    process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = mode === "pilot" ? appId : "";
    const page = await (await get("?teamId=team-1")).json() as { items: { environmentMode: string }[] };
    const detail = await (await get("/" + appId)).json() as Record<string, unknown>;
    assert.equal(page.items[0].environmentMode, mode);
    assert.equal(detail.environmentMode, mode);
  }
});

test("environment list binds the authorized page to the path and preserves the exact revision", async () => {
  const api = new Hono();
  const page = { items: [item], defaultEnvironmentId: null, defaultWorkEnvironmentId: null };
  const repository = { async manageAppEnvironment() { return page; } };
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  const res = await api.request("/v1/apps/" + appId + "/environments", { headers: { authorization: "Bearer fixture" } });
  assert.deepEqual(await res.json(), { appId, ...page });
});

test("pilot summaries expose only app-level management to direct admins", async t => {
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  });
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  for (const level of ["read", "write", "admin"]) {
    const page = await (await fixture(true, level)("?teamId=team-1")).json() as { items: Record<string, unknown>[] };
    assert.deepEqual(page.items[0].environmentCapabilities, { canManageEnvironments: level === "admin" });
    assert.equal(page.items[0].canManageDeployment, undefined);
  }
});

test("multi summaries expose app-scoped checkout information without credential material",async()=>{
  for (const remote of ["https://git.example.com/team/project.git","ssh://git@git.example.com:2222/team/project.git"]) {
    const page = await (await fixture(true,"write",remote)("?teamId=team-1")).json() as {items: any[]};
    assert.deepEqual(page.items[0].checkout,{gitRemoteUrl:remote,gitAuthKind:"gitea_deploy_key",provisionStatus:"ready"});
  }
  const onlyEnvironment = await (await fixture(true, "none")("?teamId=team-1")).json() as {items: any[]};
  assert.equal(onlyEnvironment.items[0]?.checkout, undefined);
  for(const remote of ["https://user:token@git.example.com/team/project.git","https://git.example.com/team/project.git?token=hidden","ssh://token@git.example.com/team/project.git"]){
    const page = await (await fixture(true,"write",remote)("?teamId=team-1")).json();
    assert.doesNotMatch(JSON.stringify(page), /token|hidden/);
  }
});
