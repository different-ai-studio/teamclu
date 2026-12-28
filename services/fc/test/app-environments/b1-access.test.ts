import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { resolveTarget, type TargetInput } from "../../src/lib/app-environments/resolve.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

const appId = "10000000-0000-4000-8000-000000000001";
const initialId = "20000000-0000-4000-8000-000000000002";
const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
const memberId = "40000000-0000-4000-8000-000000000004";
const expectedRevision = "9007199254740993";
const enabledAt = "2026-12-29T00:00:00Z";

test("only an authorized active multi-environment target can select Test without seeing Prod", () => {
  const input: TargetInput = { appId, initialId, enabledAt, requestedId: appEnvironmentId, phase: "active",
    operation: "write", authorizedIds: new Set([appEnvironmentId]) };
  assert.equal(resolveTarget(input).environmentId, appEnvironmentId);
  for (const patch of [{ phase: "shadow" as const }, { enabledAt: null }, { requestedId: initialId }]) {
    assert.throws(() => resolveTarget({ ...input, ...patch }), { statusCode: 404 });
  }
});

test("legacy multi-environment list does not project hidden defaults or runtime fields", async () => {
  const db = appsSupabase({ sharedState: { app_environments: [], apps: [{ id: appId, team_id: "team-1", name: "Sample",
    slug: "sample", app_code: "a-k7m2q9vx4n8p", type: "static", created_by_actor_id: "actor-app-1", created_at: enabledAt,
    updated_at: enabledAt, default_environment_id: initialId, default_work_environment_id: initialId,
    multi_environment_enabled_at: enabledAt, fc_endpoint: "https://hidden.invalid", fc_status: "live" }] },
    calls: [], actorRow: { id: "actor-app-1" } });
  const result = await appsRepo(db).listAppsPage({ teamId: "team-1", limit: 10 });
  assert.equal(result.items[0].multiEnvironmentEnabledAt, enabledAt);
  assert.equal(result.items[0].id, appId);
  assert.doesNotMatch(JSON.stringify(result.items[0]), /20000000-|hidden.invalid|live/);
});

test("permission PUT accepts literal none, uses path IDs and rejects duplicate targets or unsafe revisions", async () => {
  const api = new Hono();
  const calls: unknown[] = [];
  const repository = { async setAppEnvironmentPermission(input: unknown) { calls.push(input); return { bindingRevision: "9007199254740994" }; } };
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  const put = (extra: object, query = "") => api.request(
    `/v1/apps/${appId}/environments/${appEnvironmentId}/permissions/${memberId}${query}`,
    { method: "PUT", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify({ level: "none", expectedRevision, ...extra }) });
  assert.equal((await put({})).status, 200);
  assert.equal((await put({}, "?appEnvironmentId=" + appEnvironmentId)).status, 400);
  for (const bad of [{ appEnvironmentId }, { level: "prompt" }, { level: null }, { expectedRevision: 1 },
    { expectedRevision: "9223372036854775808" }, { actorId: memberId }]) {
    assert.equal((await put(bad)).status, 400);
  }
  assert.deepEqual(calls, [{ appId, appEnvironmentId, memberId, level: "none", expectedRevision }]);
});

test("pilot defaults closed, authenticates first and never passes identity from a request", async () => {
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  const input = { appId, appEnvironmentId, memberId, level: "inherit" as const, expectedRevision };
  const db = appsSupabase({ calls: [], actorRow: { id: memberId } });
  let count = 0;
  const repo = appsRepo(db, { createServiceRoleClient: () => {
    count++;
    return { async rpc(name: string, args: any) {
      assert.equal(name, "set_app_environment_permission");
      assert.deepEqual(args, { p_caller_user_id: "user-app-1", p_app_id: appId, p_app_environment_id: appEnvironmentId,
        p_member_id: memberId, p_level: "inherit", p_expected_revision: expectedRevision });
      return { data: { bindingRevision: expectedRevision } };
    } };
  } });
  try {
    delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    await assert.rejects(repo.setAppEnvironmentPermission(input), { statusCode: 404 });
    assert.equal(count, 0);
    process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
    assert.deepEqual(await repo.setAppEnvironmentPermission(input), { bindingRevision: expectedRevision });
    assert.equal(count, 1);
  } finally {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  }
});

test("legacy adapters never project a hidden secondary default or serve overridden resources with app admin rights", async () => {
  const state = {
    apps: [{ id: appId, team_id: "team-1", name: "Sample", slug: "sample", app_code: "a-k7m2q9vx4n8p",
      type: "static", created_by_actor_id: "actor-app-1", created_at: enabledAt, updated_at: enabledAt,
      default_environment_id: initialId, default_work_environment_id: appEnvironmentId, multi_environment_enabled_at: enabledAt }],
    app_environments: [{ id: initialId, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: initialId, phase: "active" }],
    app_environment_permissions: [] as any[],
  };
  const db = appsSupabase({ sharedState: state, calls: [], actorRow: { id: "actor-app-1" } });
  const repo = appsRepo(db).withAppEnvironment(initialId);
  assert.doesNotMatch(JSON.stringify(await repo.getApp(appId)), new RegExp(appEnvironmentId));
  state.app_environment_permissions.push({ app_id: appId, app_environment_id: initialId, member_id: "actor-app-1", level: "read" });
  await assert.rejects(repo.listAppEnv(appId), { statusCode: 403 });
  state.app_environments.push({ id: appEnvironmentId, app_id: appId });
  await assert.rejects(repo.withAppEnvironment(appEnvironmentId).listAppEnv(appId), { statusCode: 503 });
});

test("environment role reads preserve explicit none and fail closed on invalid storage results", async () => {
  const { effectiveEnvironmentRole } = await import("../../src/lib/app-environments/access.js");
  const actor = (data: unknown) => ({ actorId: memberId, service: { async rpc(name: string, args: unknown) {
    assert.equal(name, "effective_environment_role");
    assert.deepEqual(args, { p_actor_id: memberId, p_app_id: appId, p_app_environment_id: appEnvironmentId });
    return { data };
  } } });
  assert.equal(await effectiveEnvironmentRole(actor("none"), appId, appEnvironmentId), "none");
  await assert.rejects(effectiveEnvironmentRole(actor("owner"), appId, appEnvironmentId), { statusCode: 503 });
});

test("permission list is pilot-only, non-cacheable, actor-bound and rejects target selectors", async () => {
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  const api = new Hono();
  const items = [{ appEnvironmentId, name: "Test", memberId, level: "none", effectiveRole: "none",
    editable: true, bindingRevision: expectedRevision }];
  let forbidden = false;
  const repository = appsRepo(appsSupabase({ calls: [], actorRow: { id: memberId } }), {
    createServiceRoleClient: () => ({ async rpc(name: string, args: any) {
      assert.equal(name, "list_app_environment_permissions");
      assert.deepEqual(args, { p_caller_user_id: "user-app-1", p_app_id: appId });
      return forbidden ? { error: { code: "PT403" } } : { data: items };
    } }),
  });
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  const get = (query = "") => api.request(`/v1/apps/${appId}/environment-permissions${query}`,
    { headers: { authorization: "Bearer fixture" } });
  try {
    delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    assert.equal((await get()).status, 404);
    process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
    assert.equal((await get("?appEnvironmentId=" + initialId)).status, 400);
    const res = await get();
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await res.json(), { items });
    forbidden = true;
    assert.equal((await get()).status, 403);
  } finally {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  }
});
