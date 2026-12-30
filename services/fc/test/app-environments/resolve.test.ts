import { mockEnvironmentDetail } from "../fixtures/environment-service.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { resolveTarget, type TargetInput } from "../../src/lib/app-environments/resolve.js";

Object.assign(process.env, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "stage" });
const appId = "1abcdef0-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000001";
const initialId = "20000000-0000-4000-8000-000000000002";
const foreign = "20000000-0000-4000-8000-000000000001";
const at = "2026-12-27T00:00:00.123456Z";
const single: TargetInput = {
  appId, initialId, enabledAt: null, requestedId: null, phase: "active", operation: "detail",
  authorizedIds: new Set([initialId]),
};

test("a1_resolve fixed identity and sticky multi-environment requirement", () => {
  assert.deepEqual(resolveTarget(single), { appId, mode: "active", environmentId: initialId });
  for (const phase of ["legacy", "shadow"] as const) {
    assert.deepEqual(resolveTarget({ ...single, phase }), { appId, mode: "legacy", environmentId: null });
    assert.throws(() => resolveTarget({ ...single, phase, requestedId: foreign }), { statusCode: 404 });
  }
  for (const operation of ["detail", "write"] as const) {
    assert.throws(() => resolveTarget({ ...single, operation, enabledAt: at }), { code: "app_environment_required" });
  }
  assert.equal(resolveTarget({ ...single, operation: "summary", enabledAt: at }).environmentId, null);
  assert.throws(() => resolveTarget({ ...single, initialId: null }), { statusCode: 503 });
  assert.throws(() => resolveTarget({ ...single, authorizedIds: new Set() }), { statusCode: 404 });
});

function fixture({ enabledAt = null, hidden = false, fault = "", reader = false, delegated = false }: {
  enabledAt?: string | null; hidden?: boolean; fault?: string; reader?: boolean; delegated?: boolean;
} = {}) {
  const calls: any[] = [];
  const row = (id: string, env: string) => ({
    id, team_id: "team-1", name: "Sample", slug: "sample", app_code: "a-k7m2q9vx4n8p",
    created_by_actor_id: "actor-app-1", created_at: at, updated_at: at, type: "static",
    default_environment_id: env, default_work_environment_id: env, multi_environment_enabled_at: enabledAt,
  });
  const state = {
    apps: hidden ? [] : [row(appId, initialId), row(other, foreign)],
    app_member_access: [{ app_id: appId, member_id: "reader", permission_level: "read" }],
    app_environments: [{ id: initialId, app_id: appId }, { id: foreign, app_id: other }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: initialId, phase: "active" }],
    sessions: hidden ? [] : [{ id: "30000000-0000-4000-8000-000000000001", app_id: appId, created_at: at, updated_at: at }],
  };
  const db = appsSupabase({ sharedState: state, calls, actorRow: { id: reader ? "reader" : "actor-app-1" } });
  mockEnvironmentDetail(db, appId, initialId, reader ? "read" : "admin");
  if (delegated) db.rpc = async (name: string) => {
    assert.equal(name, "caller_app_access");
    return { data: [{ level: "admin", delegated: true, is_creator: false }] };
  };
  const from = db.from.bind(db);
  db.from = (table: string) => {
    const builder = from(table);
    // PostgreSQL uuid equality is case-insensitive, returned IDs are canonical.
    const normalize = (value: unknown) => value === appId.toUpperCase() ? appId : value;
    const eq = builder.eq.bind(builder);
    const inList = builder.in.bind(builder);
    builder.eq = (column: string, value: unknown) => eq(column, normalize(value));
    builder.in = (column: string, values: unknown[]) => inList(column, values.map(normalize));
    if (table === "app_environment_migrations" && fault === "mapping") {
      builder.maybeSingle = async () => ({ error: { code: "42P01" } });
    }
    if (table === "apps") {
      builder.or = (filter: string) => {
        assert.equal(filter, `created_at.lt."${at}",and(created_at.eq."${at}",id.lt."${appId}")`);
        return builder.eq("id", other);
      };
      const select = builder.select.bind(builder);
      builder.select = (columns: string) => {
        if (columns.includes("default_environment_id") && (fault === "old" || fault === "denied")) {
          builder.then = (ok: any) => ok({ error: {
            code: fault === "old" ? "42703" : "42501", message: "column apps.default_environment_id does not exist",
          } });
        }
        return select(columns);
      };
    }
    return builder;
  };
  let privileged = 0;
  const repo = appsRepo(db, { createServiceRoleClient: () => { privileged++; return db; } });
  const api = new Hono();
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repo, createAuthRepository: () => ({}) }));
  const request = async (path: string, method = "GET", json?: any) => {
    const response = await api.request("/v1/apps" + path, {
      method, headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify(json),
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { request, repo, calls, privileged: () => privileged, state };
}

test("a1_resolve list keyset keeps microseconds, getApp and Session list preserve legacy fields", async () => {
  const { request } = fixture();
  const first = await request("?teamId=team-1&limit=1");
  assert.equal(first.status, 200);
  assert.equal(first.body.items[0].defaultEnvironmentId, initialId);
  const next = await request("?teamId=team-1&limit=1&cursor=" + encodeURIComponent(first.body.nextCursor));
  assert.equal(next.body.items[0].id, other);
  assert.equal(next.body.items[0].defaultEnvironmentId, foreign);
  const app = await request("/" + appId);
  assert.equal(app.body.name, "Sample");
  assert.equal(app.body.defaultWorkEnvironmentId, initialId);
  assert.equal(app.body.multiEnvironmentEnabledAt, null);
  assert.equal((await request("/" + appId + "/sessions")).body.items.length, 1);
});

test("a1_resolve cross-app, malformed, missing access and hidden apps never reach privileged lookup", async () => {
  const { request, privileged } = fixture();
  for (const id of [foreign, "", "bad", initialId + "&appEnvironmentId=" + foreign]) {
    const result = await request("/" + appId + "?appEnvironmentId=" + id);
    assert.ok([400, 404].includes(result.status), String(result.status));
  }
  assert.equal(privileged(), 0);
  const denied = fixture({ reader: true });
  assert.equal((await denied.request("/" + appId + "?appEnvironmentId=" + foreign, "PATCH", { name: "New" })).status, 403);
  assert.equal(denied.privileged(), 0);
  const hidden = fixture({ hidden: true });
  assert.equal((await hidden.request("/" + appId + "?appEnvironmentId=" + initialId)).status, 404);
  assert.deepEqual((await hidden.request("/" + appId + "/sessions")).body, { items: [] });
  assert.equal(hidden.privileged(), 0);
});

test("a1_resolve one remaining environment still requires explicit target for sensitive operations", async () => {
  const { request, calls, repo } = fixture({ enabledAt: at });
  assert.equal((await request("?teamId=team-1")).body.items[0].multiEnvironmentEnabledAt, at);
  for (const [path, method] of [
    ["", "GET"], ["", "PATCH"], ["/deploy", "POST"], ["/env", "GET"],
    ["/data/tables", "GET"], ["/logs", "GET"], ["/storage/objects", "GET"],
    ["/custom-domain", "GET"], ["/cron-jobs", "GET"], ["/runtime-info", "GET"],
  ]) {
    const result = await request("/" + appId + path + "?environmentId=" + initialId, method,
      path === "/deploy" ? { declaration: { build: { kind: "container", output: ".", context: ".", dockerfile: "Dockerfile" },
        start: { port: 9000 } } } : undefined);
    assert.equal(result.status, 409, method + path);
    assert.equal(result.body.error.code, "app_environment_required");
  }
  assert.equal((await request("/" + appId + "?environmentId=" + initialId, "DELETE")).status, 400);
  await assert.rejects(repo.listAppEnv(appId), { code: "app_environment_required" });
  assert.equal((await request("/" + appId + "?appEnvironmentId=" + initialId)).status, 200);
  assert.equal((await request("/" + appId, "PATCH", { name: "New", appEnvironmentId: foreign })).status, 404);
  assert.equal(calls.some(c => c.op === "update"), false);
});

test("a1_resolve only old schema can fall back, broken lookups fail closed", async () => {
  const old = fixture({ fault: "old" });
  assert.equal((await old.request("/" + appId)).status, 200);
  assert.equal((await old.request("/" + appId + "?appEnvironmentId=" + initialId)).status, 404);
  for (const fault of ["denied", "mapping"]) {
    const { request } = fixture({ fault });
    assert.equal((await request("/" + appId)).status, 503);
  }
});

test("a1_resolve org-only visibility keeps old detail but cannot select or bypass the sticky marker", async () => {
  const org = fixture({ reader: true });
  org.state.app_member_access.length = 0;
  assert.equal((await org.request("/" + appId)).status, 200);
  assert.equal((await org.request("/" + appId + "?appEnvironmentId=" + initialId)).status, 404);
  org.state.apps[0].multi_environment_enabled_at = at;
  assert.equal((await org.request("/" + appId)).status, 409);
  assert.equal(org.privileged(), 0);
});

test("a1_resolve implicit targets ignore both mutable defaults, broken mapping cannot downgrade", async () => {
  const { request, state } = fixture();
  const replacement = "20000000-0000-4000-8000-000000000003";
  state.apps[0].default_environment_id = state.apps[0].default_work_environment_id = replacement;
  state.app_environments.push({ id: replacement, app_id: appId });
  assert.equal((await request("/" + appId)).status, 200);
  assert.equal((await request("/" + appId + "?appEnvironmentId=" + replacement)).status, 404);
  state.app_environment_migrations.length = 0;
  assert.equal((await request("/" + appId)).status, 503);
});

test("a1_resolve delegated admin cannot trigger a mapping lookup for a restricted operation", async () => {
  const { request, privileged } = fixture({ delegated: true });
  assert.equal((await request("/" + appId, "PATCH", { visibility: "team" })).status, 403);
  assert.equal((await request("/" + appId, "PATCH", { copyDeploymentConfirmed: true })).status, 404);
  assert.equal((await request("/" + appId, "DELETE")).status, 403);
  assert.equal(privileged(), 0);
});

test("a1_resolve uppercase UUID paths use canonical app identity for implicit and explicit requests", async () => {
  const { request, state } = fixture();
  const path = "/" + appId.toUpperCase() + "/cron-jobs";
  const explicit = path + "?appEnvironmentId=" + initialId;
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(explicit)).status, 200);
  state.apps[0].multi_environment_enabled_at = at;
  const missing = await request(path);
  assert.equal(missing.status, 409);
  assert.equal(missing.body.error.code, "app_environment_required");
  assert.equal((await request(explicit)).status, 200);
});

test("gateway selectors never reach the application service or select an implicit undeploy", async () => {
  const {request,privileged}=fixture();
  for (const suffix of ["", "?appEnvironmentId=" + initialId]) {
    const path = "/" + appId + "/undeploy" + suffix;
    assert.equal((await request(path, "POST", {gatewayEnvironmentId:initialId})).status,400);
    assert.equal((await request(path + (suffix ? "&" : "?") + "gatewayEnvironmentId=" + initialId,"POST")).status,400);
  }
  assert.equal(privileged(),0);
});
