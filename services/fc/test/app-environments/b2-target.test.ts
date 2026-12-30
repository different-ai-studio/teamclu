import { mockEnvironmentDetail } from "../fixtures/environment-service.js";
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
Object.assign(process.env, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "stage" });
const item = { appEnvironmentId, code: "test", name: "Test", branch: null,
  bindingRevision: "9007199254740993", lifecycle: "active" };

function fixture(enabled: boolean, level = "admin", remote = "https://git.example.com/team/project.git", kind = "gitea_deploy_key") {
  const db = appsSupabase({ calls: [], actorRow: { id: "actor-app-1" }, sharedState: {
    apps: [{ id: appId, team_id: "team-1", name: "Sample", slug: "sample", app_code: "a-k7m2q9vx4n8p",
      type: "static", provision_status: "ready", git_remote_url: remote, git_auth_kind: kind, created_by_actor_id: "owner", created_at: now, updated_at: now,
      default_environment_id: enabled ? hidden : appEnvironmentId, default_work_environment_id: enabled ? hidden : appEnvironmentId,
      multi_environment_enabled_at: enabled ? now : null, fc_endpoint: "https://hidden.invalid" }],
    app_environments: [{ id: appEnvironmentId, app_id: appId, lifecycle: "active" }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: appEnvironmentId, phase: "active" }],
    app_member_access: [{ app_id: appId, member_id: "actor-app-1", permission_level: level }],
    app_environment_permissions: [],
  } });
  mockEnvironmentDetail(db, appId, appEnvironmentId, level);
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
  assert.doesNotMatch(JSON.stringify(detail), /20000000-|hidden.invalid/);
  assert.equal(detail.appEnvironmentId, appEnvironmentId);
  assert.equal(detail.environmentMode, "multi");
});

test("A1 keeps implicit detail and advertises environment management only for a mapped hosted repository", async () => {
  for (const [kind, mode] of [["gitea_deploy_key", "pilot"], ["external", "legacy"]]) {
    const get = fixture(false, "admin", "https://git.example.com/team/project.git", kind);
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

test("multi summaries expose only app-level management to direct admins", async () => {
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

test("a hosted pre-A1 application uses the old protocol without touching environment tables", async () => {
  const calls: { table: string }[] = [];
  const db = appsSupabase({ calls, actorRow: { id: "actor-app-1" }, sharedState: {
    apps: [{ id: appId, team_id: "team-1", name: "Sample", slug: "sample", app_code: "a-k7m2q9vx4n8p",
      type: "static", git_remote_url: "https://git.example.com/team/project.git", git_auth_kind: "gitea_deploy_key",
      created_by_actor_id: "actor-app-1", created_at: now, updated_at: now }],
  } });
  const repo = appsRepo(db);
  const page = await repo.listAppsPage({ teamId: "team-1" });
  assert.equal(page.items[0].environmentMode, "legacy");
  assert.equal((await repo.getApp(appId, { includeOriginSecurity: false }))?.environmentMode, "legacy");
  assert.ok(!calls.some(call => call.table === "app_environments" || call.table === "app_environment_migrations"));
});
