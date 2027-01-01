import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createHonoRouterAdapter } from "../src/lib/hono-adapter.js";

function fixture(mode?: string) {
  const app = new Hono();
  const previous = process.env.APPS_MANAGEMENT_MODE;
  if (mode === undefined) delete process.env.APPS_MANAGEMENT_MODE;
  else process.env.APPS_MANAGEMENT_MODE = mode;
  let calls = 0;
  try {
    const router = createHonoRouterAdapter(app, {
      createRepository: () => ({}), createAuthRepository: () => ({}), createSystemRepository: () => ({}),
    });
    const handle = async () => ({ body: { calls: ++calls } });
    router.post("/v1/apps", handle);
    router.get("/v1/apps/:appId", handle);
    router.post("/v1/apps/:appId/deploy/finalize", handle);
    router.delete("/v1/apps/:appId/deploy/preflight", handle);
    router.get("/v1/apps/:appId/git-credential", { appMaintenance: "issue" }, handle);
    router.delete("/v1/apps/:appId/git-credential/:deployKeyId", { appMaintenance: "release" }, handle);
    router.put("/v1/apps/:appId/env/:key", handle);
    router.post("/v1/teams/:teamId/api-confirmations", handle);
    router.post("/v1/internal/app-cron/tick", { auth: "cron-tick" }, handle);
    router.post("/v1/apps/:appId/storage/sts", { auth: "app-token" }, handle);
    router.post("/v1/apps/:appId/environments/:env/server-actions", { auth: "app-token" }, handle);
    router.post("/v1/apps/:appId/actions/:actionId/ack", handle);
    router.post("/v1/sessions", handle);
    return { calls: () => calls, request: (method: string, path: string, auth = true) =>
      app.request("/v1/" + path, { method, headers: auth ? { authorization: "Bearer mock" } : {} }) };
  } finally {
    if (previous === undefined) delete process.env.APPS_MANAGEMENT_MODE;
    else process.env.APPS_MANAGEMENT_MODE = previous;
  }
}

test("default and explicit normal restore management, invalid mode refuses startup", async () => {
  for (const mode of [undefined, "normal"]) assert.equal((await fixture(mode).request("POST", "apps")).status, 200);
  assert.throws(() => fixture("pausd"), /APPS_MANAGEMENT_MODE/);
});

for (const mode of ["drain", "paused"]) test(mode + " gates management only, after authentication", async () => {
  const f = fixture(mode);
  assert.equal((await f.request("POST", "apps", false)).status, 401);
  for (const [method, path] of [["POST","apps"], ["GET","apps/a/git-credential"], ["PUT","apps/a/env/x"], ["POST","teams/t/api-confirmations"]]) {
    const res = await f.request(method, path);
    assert.equal(res.status, 503);
    assert.ok(res.headers.get("retry-after"));
    assert.equal((await res.json() as { error: { code: string } }).error.code, "app_management_paused");
  }
  assert.equal(f.calls(), 0);
  for (const [method,path] of [["GET","apps/a"], ["POST","apps/a/storage/sts"], ["POST","apps/a/environments/e/server-actions"],
    ["POST","apps/a/actions/x/ack"], ["POST","sessions"], ["DELETE","apps/a/git-credential/1"]]) {
    assert.equal((await f.request(method,path)).status, 200);
  }
  const expected = mode === "paused" ? 503 : 200;
  assert.equal((await f.request("POST","apps/a/deploy/finalize")).status, expected);
  assert.equal((await f.request("DELETE","apps/a/deploy/preflight")).status, expected);
  const old = process.env.APP_CRON_SECRET;
  try {
    process.env.APP_CRON_SECRET = "mock";
    assert.equal((await f.request("POST","internal/app-cron/tick",false)).status, 401);
    assert.equal((await f.request("POST","internal/app-cron/tick")).status, expected);
  } finally {
    if (old === undefined) delete process.env.APP_CRON_SECRET;
    else process.env.APP_CRON_SECRET = old;
  }
});

test("real registered routes reject new work before handlers and retain runtime authentication", async () => {
  const { registerApps } = await import("../src/lib/routes/apps.js");
  const { registerAppGitRoutes } = await import("../src/lib/forge/git-routes.js");
  const app = new Hono();
  const old = process.env.APPS_MANAGEMENT_MODE;
  try {
    process.env.APPS_MANAGEMENT_MODE = "paused";
    const router = createHonoRouterAdapter(app, {
      createRepository: () => ({}), createAuthRepository: () => ({}), createSystemRepository: () => ({}),
    });
    registerApps(router);
    registerAppGitRoutes(router);
  } finally {
    if (old === undefined) delete process.env.APPS_MANAGEMENT_MODE;
    else process.env.APPS_MANAGEMENT_MODE = old;
  }
  for (const [method, suffix] of [["POST","copies"],["POST","undeploy"],["GET","git-credential"],
    ["POST","deploy/preflight"],["POST","cron-jobs"],["PATCH","environment-defaults"],["POST","environments"]]) {
    const res = await app.request("/v1/apps/a/" + suffix, { method, headers: { authorization: "Bearer mock" } });
    assert.equal(res.status, 503, suffix);
    assert.equal(res.headers.get("retry-after"), "60");
  }
  const sts = await app.request("/v1/apps/a/storage/sts", { method: "POST" });
  assert.equal(sts.status, 401);
});
