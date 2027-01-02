import { ApiError } from "../../src/lib/http-utils.js";
import { installOriginEnv, ORIGIN_CONFIG } from "../fixtures/apps-origin-auth/config.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";
import {
  startDeploy,
  finalizeDeploy,
  needsDatabase,
  checkDeployInProgress,
  isStaleDeploy,
  parseOptionalGitCommitSha,
  parseAppDeployDeclaration,
  parseDeployedImage,
  assertDeployAllowed,
  STALE_DEPLOY_MS,
} from "../../src/lib/provisioning/app-deploy.js";
import { FunctionNotReadyError } from "../../src/lib/app-platform/provider.js";

let restoreOriginEnv: () => void;
before(() => { restoreOriginEnv = installOriginEnv(); });
after(() => restoreOriginEnv());

test("finalize verifies a native private origin after reconciling a timed-out FC create", async (t) => {
  const previousMode = process.env.APPS_FC_ORIGIN_MODE;
  t.after(() => {
    if (previousMode === undefined) delete process.env.APPS_FC_ORIGIN_MODE;
    else process.env.APPS_FC_ORIGIN_MODE = previousMode;
  });
  process.env.APPS_FC_ORIGIN_MODE = "private-trigger-jwt";
  const events: string[] = [];
  const image = "registry.example/apps/a@sha256:" + "a".repeat(64);
  const endpoint = "https://app-hash.cn-hangzhou-vpc.fcapp.run";
  let submitted: any;
  let triggerConfig: string;
  const client = {
    getFunction: async () => {
      events.push("getFunction");
      if (!submitted) throw { code: "FunctionNotFound", statusCode: 404 };
      return { body: { ...submitted, state: "Active", lastUpdateStatus: "Successful",
        customContainerConfig: { ...submitted.customContainerConfig, resolvedImageUri: image } } };
    },
    createFunctionWithOptions: async (request: any) => {
      events.push("createFunction");
      submitted = request.body;
      throw Object.assign(new Error("connection timed out"), { code: "ConnectTimeout" });
    },
    createTrigger: async (_name: string, request: any) => {
      events.push("createTrigger");
      triggerConfig = request.body.triggerConfig;
    },
    getTrigger: async () => {
      events.push("getTrigger");
      return { body: { triggerConfig, httpTrigger: { urlIntranet: endpoint } } };
    },
    listTriggers: async () => {
      events.push("listTriggers");
      return { body: { triggers: [{ triggerType: "http", triggerName: "http" }] } };
    },
    listCustomDomains: async () => {
      events.push("listCustomDomains");
      return { body: { customDomains: [] } };
    },
    getScalingConfig: async () => ({ body: { minInstances: 0 } }),
  };
  const fcOps = makeFcOps(client, { bucket: "b", role: undefined, region: "cn-hangzhou", originAuth: ORIGIN_CONFIG });
  const result = await finalizeDeploy({ fcOps }, {
    appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", appType: "static_web",
    fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", ossObjectName: "",
    image, declaration: { build: { kind: "container", output: "." }, start: { port: 8080 } },
  });
  assert.equal(result.fcEndpoint, endpoint);
  assert.equal(JSON.parse(triggerConfig!).authType, "jwt");
  assert.equal(JSON.parse(triggerConfig!).disableURLInternet, true);
  assert.deepEqual(events, ["getFunction", "createFunction", "getFunction", "getFunction", "createTrigger", "getTrigger", "listTriggers", "listCustomDomains"]);
});

test("finalize never creates an entrypoint when timed-out FC update remains ambiguous", async () => {
  let entrypoints = 0;
  const client = {
    getFunction: async () => ({ body: { functionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", state: "Active", lastUpdateStatus: "Successful" } }),
    updateFunctionWithOptions: async () => { throw Object.assign(new Error("read timed out"), { code: "SDK.TimeoutError" }); },
  };
  const fc = makeFcOps(client, { bucket: "b", role: undefined, region: "cn-hangzhou" });
  await assert.rejects(() => finalizeDeploy({ fcOps: {
    ...fc,
    ensureHttpTrigger: async () => { entrypoints++; return { internetUrlDisabled: true }; },
    ensureCustomDomain: async () => { entrypoints++; return "http://unused"; },
  } }, {
    appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", appType: "static_web",
    fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", ossObjectName: "apps/a/code.zip",
    declaration: { build: { kind: "node", output: ".output" }, start: { fcRuntime: "custom.debian10", command: ["node"], port: 8080, layers: [] } },
  }), /timed out/);
  assert.equal(entrypoints, 0);
});

test("finalize continues to the protected entrypoint after a timed-out FC update is reconciled", async () => {
  const events: string[] = [];
  let submitted: any;
  const client = {
    getFunction: async () => {
      events.push("getFunction");
      return { body: submitted
        ? { ...submitted, functionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", state: "Active", lastUpdateStatus: "Successful",
          layers: submitted.layers.map((arn: string) => ({ arn })) }
        : { functionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", state: "Active", lastUpdateStatus: "Successful" } };
    },
    updateFunctionWithOptions: async (_name: string, request: any) => {
      events.push("updateFunction");
      submitted = request.body;
      throw Object.assign(new Error("read timed out"), { code: "SDK.TimeoutError" });
    },
  };
  const fc = makeFcOps(client, { bucket: "b", role: undefined, region: "cn-hangzhou" });
  const result = await finalizeDeploy({ fcOps: {
    ...fc,
    setMinInstances: async () => ({ changed: false }),
    ensureHttpTrigger: async () => { events.push("trigger"); return { internetUrlDisabled: true }; },
    ensureCustomDomain: async (_name, host) => { events.push("origin"); return `http://${host}`; },
  } }, {
    appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", appType: "static_web",
    fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc", ossObjectName: "apps/a/code.zip",
    declaration: { build: { kind: "node", output: ".output" }, start: { fcRuntime: "custom.debian10", command: ["node"], port: 8080, layers: [] } },
  });
  assert.equal(result.fcEndpoint, "http://demo-3f1c9a2e.origins.test");
  assert.deepEqual(events, ["getFunction", "updateFunction", "getFunction", "getFunction", "trigger", "origin"]);
});

test("startDeploy mints the upload handle and names the function + object", async () => {
  const out = await startDeploy(
    { mintUploadUrl: async (k: string) => `https://oss.example/put/${k}?sig=x` },
    { appId: "3f1c9a2e-0000-4000-8000-000000000abc", region: "cn-hangzhou" },
  );
  assert.equal(out.fcFunctionName, "tc-app-3f1c9a2e-0000-4000-8000-000000000abc");
  assert.equal(out.fcRegion, "cn-hangzhou");
  assert.equal(out.ossObjectName, "apps/3f1c9a2e-0000-4000-8000-000000000abc/code.zip");
  assert.match(out.presignedPut, /code\.zip\?sig=x/);
});

test("startDeploy keeps the stored legacy function name on redeploy", async () => {
  const out = await startDeploy(
    { mintUploadUrl: async () => "https://oss.example/put" },
    { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "new-slug", region: "cn-shenzhen", fcFunctionName: "legacy-fn" },
  );
  assert.equal(out.fcFunctionName, "legacy-fn");
  assert.equal(out.fcRegion, "cn-shenzhen");
});

test("startDeploy does NOT touch FC — the code object does not exist yet", async () => {
  // Regression: creating the function here made CreateFunction reference an OSS
  // object the daemon had not uploaded. Function creation belongs in finalize.
  let mintCalls = 0;
  await startDeploy(
    { mintUploadUrl: async () => { mintCalls += 1; return "https://oss.example/put"; } },
    { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", region: "cn-hangzhou" },
  );
  assert.equal(mintCalls, 1);
});

test("finalizeDeploy provisions the org DB + schema, then sets code + env together", async () => {
  const calls: any[] = [];
  const orgId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const declaration = {
    build: { kind: "python" as const, output: "." },
    start: { fcRuntime: "custom.debian12", command: ["python3"], args: ["app.py"], port: 8088 },
  };
  const out = await finalizeDeploy(
    {
      appsAdminUrl: "postgres://host:5432/postgres",
      provisionDb: async (adminUrl, params) => {
        calls.push(["provisionDb", adminUrl, params]);
        return {
          schema: "app_demo",
          role: "app_role",
          database: "tc_org_aaaaaaaabbbb4ccc8dddeeeeeeeeeeee",
          connectionString: `postgres://app_role:pw-fixed@host:5432/tc_org_aaaaaaaabbbb4ccc8dddeeeeeeeeeeee?options=-c%20search_path%3Dapp_demo`,
        };
      },
      fcOps: {
        ensureFunction: async (n: string, a: any) => { calls.push(["ensureFunction", n, a]); },
        ensureHttpTrigger: async (n: string) => { calls.push(["trigger", n]); return { internetUrlDisabled: true as const }; },
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
      genPassword: () => "pw-fixed",
    },
    {
      appId: "3f1c9a2e-0000-4000-8000-000000000abc",
      slug: "demo",
      orgId,
      appType: "data_app",
      fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc",
      ossObjectName: "apps/3f1c9a2e-0000-4000-8000-000000000abc/code.zip",
      declaration,
    },
  );
  assert.deepEqual(out, { fcEndpoint: "http://demo-3f1c9a2e.origins.test" });

  assert.equal(calls[0][0], "provisionDb");
  assert.equal(calls[0][1], "postgres://host:5432/postgres");
  assert.equal(calls[0][2].orgId, orgId);
  const ensure = calls.find((c) => c[0] === "ensureFunction");
  assert.ok(ensure, "ensureFunction was called");
  const [, name, args] = ensure;
  assert.equal(name, "tc-app-3f1c9a2e-0000-4000-8000-000000000abc");
  assert.equal(args.ossObjectName, "apps/3f1c9a2e-0000-4000-8000-000000000abc/code.zip");
  assert.equal(args.env.PORT, "8088");
  assert.match(args.env.DATABASE_URL, /tc_org_/);
  assert.match(args.env.DATABASE_URL, /pw-fixed/);
  assert.deepEqual(args.declaration, declaration);
  assert.ok(calls.some(call => call[0] === "trigger"));
});

test("a data app without orgId fails before provisioning", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        appsAdminUrl: "postgres://host:5432/postgres",
        provisionDb: async () => { throw new Error("must not be called"); },
        fcOps: {
          ensureFunction: async () => { throw new Error("must not be called"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      },
      { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "demo", appType: "data_app", fcFunctionName: "tc-app-1", ossObjectName: "k" },
    ),
    /org/,
  );
});

test("data_app finalize rewrites DATABASE_URL host via APPS_DB_APP_URL", async () => {
  const calls: any[] = [];
  const orgId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await finalizeDeploy(
    {
      appsAdminUrl: "postgres://postgres:pw@db:5432/postgres",
      appsAppUrl: "postgres://postgres:pw@192.168.0.23:5432/postgres",
      provisionDb: async () => ({
        schema: "app_demo",
        role: "app_role",
        database: "tc_org_aaaaaaaabbbb4ccc8dddeeeeeeeeeeee",
        connectionString:
          "postgres://app_role:pw-fixed@db:5432/tc_org_aaaaaaaabbbb4ccc8dddeeeeeeeeeeee?options=-c%20search_path%3Dapp_demo",
      }),
      fcOps: {
        ensureFunction: async (_n: string, a: any) => { calls.push(a); },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
      genPassword: () => "pw-fixed",
      joinsPrivateNetwork: () => true,
    },
    {
      appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
      slug: "demo",
      orgId,
      appType: "data_app",
      fcFunctionName: "tc-app-1",
      ossObjectName: "apps/app-1/code.zip",
    },
  );
  assert.match(calls[0].env.DATABASE_URL, /@192\.168\.0\.23:5432\/tc_org_/);
  assert.doesNotMatch(calls[0].env.DATABASE_URL, /@db/);
});

test("data_app finalize fails when APPS_DB_APP_URL is set but the function joins no private network", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        appsAdminUrl: "postgres://postgres:pw@public.example:5432/postgres",
        appsAppUrl: "postgres://postgres:pw@internal.example:5432/postgres",
        provisionDb: async () => ({
          schema: "app_demo",
          role: "app_role",
          database: "tc_org_x",
          connectionString: "postgres://app_role:pw@public.example:5432/tc_org_x",
        }),
        fcOps: {
          ensureFunction: async () => { throw new Error("must not be called"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
        joinsPrivateNetwork: () => false,
      },
      {
        appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
        slug: "demo",
        orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        appType: "data_app",
        fcFunctionName: "tc-app-1",
        ossObjectName: "k",
      },
    ),
    /APPS_FC_VPC_ID/,
  );
});

test("data_app finalize fails when admin URL is compose-internal and APPS_DB_APP_URL is missing", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        appsAdminUrl: "postgres://postgres:pw@db:5432/postgres",
        provisionDb: async () => ({
          schema: "app_demo",
          role: "app_role",
          database: "tc_org_x",
          connectionString: "postgres://app_role:pw@db:5432/tc_org_x",
        }),
        fcOps: {
          ensureFunction: async () => { throw new Error("must not be called"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      },
      {
        appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
        slug: "demo",
        orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        appType: "data_app",
        fcFunctionName: "tc-app-1",
        ossObjectName: "k",
      },
    ),
    /APPS_DB_APP_URL is required/,
  );
});

test("a static app deploys with no database at all", async () => {
  // Static types have no Postgres schema and no DATABASE_URL — and must deploy
  // even when the apps database is entirely unconfigured.
  const calls: any[] = [];
  for (const appType of ["static_web", "slides"]) {
    const out = await finalizeDeploy(
      {
        fcOps: {
          ensureFunction: async (n: string, a: any) => { calls.push([appType, n, a]); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      } as any,
      {
        appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
        slug: "demo",
        appType,
        fcFunctionName: "tc-app-1",
        ossObjectName: "apps/app-1/code.zip",
        declaration: {
          build: { kind: "node", output: ".output" },
          start: {
            fcRuntime: "custom.debian10",
            command: ["/opt/nodejs20/bin/node"],
            args: ["server/index.mjs"],
            port: 9000,
          },
        },
      },
    );
    assert.deepEqual(out, { fcEndpoint: "http://demo-76af539e.origins.test" });
  }
  assert.equal(calls.length, 2);
  for (const [type, , args] of calls) {
    assert.ok(!("DATABASE_URL" in args.env), `${type}: no DATABASE_URL`);
    assert.equal(args.env.PORT, "9000");
  }
});

test("a data app without a configured database fails loudly", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        fcOps: {
          ensureFunction: async () => { throw new Error("must not be called"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      } as any,
      { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "demo", appType: "data_app", fcFunctionName: "tc-app-1", ossObjectName: "k" },
    ),
    /APPS_DB_ADMIN_URL/,
  );
});

test("an unknown or legacy type is treated as a data app", async () => {
  assert.equal(needsDatabase("fullstack_tanstack_postgres"), true);
  assert.equal(needsDatabase(""), true);
  assert.equal(needsDatabase("data_app"), true);
  assert.equal(needsDatabase("static_web"), false);
  assert.equal(needsDatabase(" slides "), false);
});

test("finalizeDeploy merges platform OAuth env into the function env", async () => {
  const calls: any[] = [];
  await finalizeDeploy(
    {
      fcOps: {
        ensureFunction: async (_n: string, a: any) => { calls.push(a); },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
    },
    {
      appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
      slug: "demo",
      appType: "static_web",
      fcFunctionName: "tc-app-1",
      ossObjectName: "apps/app-1/code.zip",
      platformAuthEnv: {
        OAUTH_CLIENT_ID: "cid",
        OAUTH_CLIENT_SECRET: "sec",
        APP_PUBLIC_URL: "http://demo-app1.apps.example",
        API_BASE: "https://api.example",
      },
    },
  );
  assert.equal(calls[0].env.OAUTH_CLIENT_ID, "cid");
  assert.equal(calls[0].env.OAUTH_CLIENT_SECRET, "sec");
  assert.equal(calls[0].env.APP_PUBLIC_URL, "http://demo-app1.apps.example");
  assert.equal(calls[0].env.API_BASE, "https://api.example");
  assert.ok(!("SUPABASE_SERVICE_ROLE_KEY" in calls[0].env));
});

test("a deploy stuck mid-flight goes stale, whatever status it is stuck in", () => {
  // finalizeDeploy writes `deploying` before calling the FC provisioner, so a
  // process killed at that point used to block every future deploy forever:
  // the staleness escape only covered `awaiting_build`.
  const started = new Date(Date.now() - STALE_DEPLOY_MS - 1000);
  for (const fc_status of ["awaiting_build", "building", "deploying"]) {
    assert.equal(
      checkDeployInProgress({ fc_status, deploy_started_at: started }),
      "stale",
      `${fc_status} must be reclaimable`,
    );
  }
});

test("a deploy that is merely in flight still blocks a second one", () => {
  const justStarted = new Date(Date.now() - 1000);
  for (const fc_status of ["awaiting_build", "building", "deploying"]) {
    assert.equal(checkDeployInProgress({ fc_status, deploy_started_at: justStarted }), "blocked");
  }
  assert.equal(checkDeployInProgress({ fc_status: "live", deploy_started_at: null }), "ok");
  assert.equal(checkDeployInProgress({ fc_status: null, deploy_started_at: null }), "ok");
  // No timestamp at all is not evidence of staleness.
  assert.equal(checkDeployInProgress({ fc_status: "deploying", deploy_started_at: null }), "blocked");
  assert.equal(isStaleDeploy("live", new Date(0)), false);
});

test("checkDeployInProgress needs only the deploy columns", () => {
  // It used to demand the whole app row (id + slug), which the supabase backend
  // does not select here — and that mismatch failed the production typecheck.
  assert.equal(checkDeployInProgress({ fcStatus: "live" }), "ok");
});

test("gitCommitSha is optional for an app with no forge repo", () => {
  assert.equal(parseOptionalGitCommitSha(undefined), null);
  assert.equal(parseOptionalGitCommitSha(null), null);
  assert.equal(parseOptionalGitCommitSha("  "), null);
  assert.equal(parseOptionalGitCommitSha("ABC1234"), "abc1234");
  assert.throws(() => parseOptionalGitCommitSha("nope"), /gitCommitSha/);
});

// ── custom domain ─────────────────────────────────────────────────────────
//
// `*.fcapp.run` refuses to forward any 3xx with `ExternalRedirectForbidden`
// (Alibaba product change, 2025-04-01), so an app that merely normalises a
// trailing slash is broken on it. Every deploy binds a custom domain instead.

test("finalizeDeploy binds a custom domain and serves the app on it", async () => {
  const prev = process.env.APPS_FC_ROUTE_DOMAIN;
  process.env.APPS_FC_ROUTE_DOMAIN = "origins.test";
  try {
    const bound: string[][] = [];
    const out = await finalizeDeploy(
      {
        fcOps: {
          ensureFunction: async () => {},
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (fn: string, domain: string) => {
            bound.push([fn, domain]);
            return `http://${domain}`;
          },
        },
      },
      {
        appId: "3f1c9a2e-0000-4000-8000-000000000abc",
        slug: "demo",
        appType: "static_web",
        fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc",
        ossObjectName: "apps/x/code.zip",
      },
    );
    // Same label as the public host, so the two correlate in logs on both sides.
    assert.deepEqual(bound, [[
      "tc-app-3f1c9a2e-0000-4000-8000-000000000abc",
      "demo-3f1c9a2e.origins.test",
    ]]);
    assert.deepEqual(out, { fcEndpoint: "http://demo-3f1c9a2e.origins.test" });
  } finally {
    if (prev === undefined) delete process.env.APPS_FC_ROUTE_DOMAIN;
    else process.env.APPS_FC_ROUTE_DOMAIN = prev;
  }
});

test("finalizeDeploy refuses to publish with no route domain", async () => {
  const prev = process.env.APPS_FC_ROUTE_DOMAIN;
  delete process.env.APPS_FC_ROUTE_DOMAIN;
  try {
    await assert.rejects(() => finalizeDeploy({ fcOps: {
      ensureFunction: async () => { throw new Error("must not mutate"); },
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
      ensureCustomDomain: async () => { throw new Error("must not mutate"); },
    } }, { appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", appType: "static_web", fcFunctionName: "fn", ossObjectName: "code.zip" }),
    (error: any) => error.statusCode === 503 && error.code === "origin_security_unavailable");
  } finally { process.env.APPS_FC_ROUTE_DOMAIN = prev; }
});

test("deleting an app drops its custom domain too", async () => {
  // The domain outlives the function and the quota is account-wide, so leaking
  // one per deleted app is how a later create starts failing for a different
  // app entirely.
  const prev = process.env.APPS_FC_ROUTE_DOMAIN;
  process.env.APPS_FC_ROUTE_DOMAIN = "origins.test";
  try {
    const dropped: string[] = [];
    const { teardownAppResources } = await import("../../src/lib/provisioning/app-delete.js");
    await teardownAppResources(
      {
        fcOps: {
          deleteFunction: async () => {},
          deleteCustomDomain: async (d: string) => { dropped.push(d); },
        },
      },
      { appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo" },
    );
    assert.deepEqual(dropped, ["demo-3f1c9a2e.origins.test"]);
  } finally {
    if (prev === undefined) delete process.env.APPS_FC_ROUTE_DOMAIN;
    else process.env.APPS_FC_ROUTE_DOMAIN = prev;
  }
});

test("a failing custom-domain delete never blocks the rest of teardown", async () => {
  const prev = process.env.APPS_FC_ROUTE_DOMAIN;
  process.env.APPS_FC_ROUTE_DOMAIN = "origins.test";
  try {
    let deletedFn = false;
    const { teardownAppResources } = await import("../../src/lib/provisioning/app-delete.js");
    const out = await teardownAppResources(
      {
        fcOps: {
          deleteFunction: async () => { deletedFn = true; },
          deleteCustomDomain: async () => { throw new Error("gone"); },
        },
      },
      { appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo" },
    );
    assert.ok(deletedFn);
    assert.deepEqual(out, { archivedRepoUrl: null });
  } finally {
    if (prev === undefined) delete process.env.APPS_FC_ROUTE_DOMAIN;
    else process.env.APPS_FC_ROUTE_DOMAIN = prev;
  }
});

// --- Container apps: a deploy that ships an image instead of a code archive.

test("a container app is minted a registry to push to, not an upload URL", async () => {
  let minted: { appId: string; sha: string | null | undefined } | null = null;
  const out = await startDeploy(
    {
      mintUploadUrl: async () => {
        throw new Error("a container deploy must not mint an OSS upload");
      },
      mintImagePush: async (appId, gitCommitSha) => {
        minted = { appId, sha: gitCommitSha };
        return {
          reference: `registry.cn-shenzhen.aliyuncs.com/ns/tc-app-${appId}:abc1234`,
          registry: "registry.cn-shenzhen.aliyuncs.com",
          username: "temp-user",
          password: "temp-token",
        };
      },
    },
    { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", region: "cn-shenzhen", buildKind: "container", gitCommitSha: "abc1234" },
  );
  assert.deepEqual(minted, { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", sha: "abc1234" });
  assert.equal(out.presignedPut, undefined);
  assert.equal(out.ossObjectName, undefined);
  assert.equal(out.image?.username, "temp-user");
  assert.match(out.image?.reference ?? "", /tc-app-76af539e-5341-4e96-bda7-6c8dacf2b092:abc1234$/);
});

test("a container deploy on a deployment with no registry names the variable", async () => {
  // The 503 a node app never sees: everything else about this deployment works,
  // and "not configured" with nothing named costs an SSH session to diagnose.
  await assert.rejects(
    () =>
      startDeploy(
        {
          mintUploadUrl: async () => "https://oss.example/put",
          imagePushUnavailable: "APPS_REGISTRY_HOST is not set",
        },
        { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", region: "cn-shenzhen", buildKind: "container" },
      ),
    (e: any) => {
      assert.equal(e.statusCode ?? e.status, 503);
      assert.match(String(e.message), /APPS_REGISTRY_HOST/);
      return true;
    },
  );
});

test("an app that declares nothing still gets the upload handle", async () => {
  // Every client older than container support sends no runtime at all.
  const out = await startDeploy(
    { mintUploadUrl: async (k: string) => `https://oss.example/${k}` },
    { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", region: "cn-shenzhen" },
  );
  assert.ok(out.presignedPut);
  assert.equal(out.image, undefined);
});

test("a container declaration needs no startup fields, and a code app may not send an image", () => {
  const spec = parseAppDeployDeclaration({
    build: { kind: "container" },
    start: { port: 5000, healthCheckPath: "/api/health" },
  });
  assert.equal(spec.build.kind, "container");
  assert.equal(spec.start.healthCheckPath, "/api/health");

  // The image belongs to the runtime that has one. Accepting it for an archive
  // deploy would let a client point the function at an unrelated build.
  assert.equal(parseDeployedImage("registry/ns/app:sha", spec), "registry/ns/app:sha");
  assert.throws(() => parseDeployedImage("", spec), /must finalize with its image/);
  const node = parseAppDeployDeclaration({
    build: { kind: "node", output: ".output" },
    start: {
      fcRuntime: "custom.debian10",
      command: ["/opt/nodejs20/bin/node"],
      args: ["server/index.mjs"],
      port: 9000,
      layers: ["Nodejs20:3"],
    },
  });
  assert.equal(parseDeployedImage(undefined, node), undefined);
  assert.throws(() => parseDeployedImage("registry/ns/app:sha", node), /only accepted for a container/);
});

test("a health check path that is not a path is refused", () => {
  assert.throws(
    () => parseAppDeployDeclaration({
      build: { kind: "container" },
      start: { port: 5000, healthCheckPath: "api/health" },
    }),
    /healthCheckPath must start with/,
  );
});

test("the deploy gate accepts every declared build kind", () => {
  assertDeployAllowed({ id: "app-1", slug: "notes", runtime: "container", authMode: "none" });
  assertDeployAllowed({ id: "app-1", slug: "notes", runtime: "python", authMode: "none" });
  assert.throws(() => assertDeployAllowed({ id: "app-1", slug: "notes", runtime: "ruby", authMode: "none" }), /not available/);
});

test("finalizeDeploy refuses an image outside the app's own repository", async () => {
  // Unchecked, this is how one app's deploy points its function at another
  // app's image: the deploy token proves who started *this* deploy, not what
  // the image is. And the refusal has to land before anything is provisioned.
  const calls: string[] = [];
  const deps = {
    appsAdminUrl: "postgres://host:5432/postgres",
    provisionDb: async () => {
      calls.push("provisionDb");
      throw new Error("must not be reached");
    },
    ensureLogStore: async () => { calls.push("ensureLogStore"); },
    fcOps: {
      ensureFunction: async () => { calls.push("ensureFunction"); },
      ensureHttpTrigger: async () => { calls.push("trigger"); return { internetUrlDisabled: true as const }; },
      ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
    },
    ownsImage: (appId: string, image: string) =>
      image.startsWith(`registry.example.com/apps/tc-app-${appId}:`),
  };
  const input = {
    appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
    slug: "demo",
    orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    appType: "data_app",
    fcFunctionName: "tc-app-app-1",
    ossObjectName: "apps/app-1/code.zip",
  };

  await assert.rejects(
    () => finalizeDeploy(deps as never, { ...input, image: "registry.example.com/apps/tc-app-app-2:sha" }),
    /this app's own repository/,
  );
  assert.deepEqual(calls, [], "nothing was provisioned for a rejected image");

  // The app's own image still finalizes.
  const out = await finalizeDeploy(
    { ...deps, provisionDb: async () => ({
        schema: "app_demo",
        role: "app_role",
        database: "tc_org_x",
        connectionString: "postgres://app_role:pw@host:5432/tc_org_x?options=-c%20search_path%3Dapp_demo",
      }) } as never,
    { ...input, image: "registry.example.com/apps/tc-app-76af539e-5341-4e96-bda7-6c8dacf2b092:sha" },
  );
  assert.deepEqual(out, { fcEndpoint: "http://demo-76af539e.origins.test" });
});

test("finalizeDeploy leaves the image unchecked where no registry is configured", async () => {
  // A deployment with no registry has no container app to finalize —
  // startDeploy refuses one before a build runs — so an absent `ownsImage`
  // must not turn into a refusal for the archive apps that do deploy there.
  let ensured: any;
  const out = await finalizeDeploy(
    {
      fcOps: {
        ensureFunction: async (_n: string, a: any) => { ensured = a; },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
    } as never,
    {
      appId: "76af539e-5341-4e96-bda7-6c8dacf2b092",
      slug: "demo",
      appType: "static_web",
      fcFunctionName: "tc-app-app-1",
      ossObjectName: "apps/app-1/code.zip",
      image: "anything.example.com/whatever:1",
    },
  );
  assert.deepEqual(out, { fcEndpoint: "http://demo-76af539e.origins.test" });
  assert.equal(ensured.image, "anything.example.com/whatever:1");
});


test("origin config is validated before provisioning and no default URL is published", async () => {
  const calls: string[] = [];
  await assert.rejects(() => finalizeDeploy({
    readOriginAuth: () => { throw new Error("Invalid apps origin configuration: APPS_FC_ROUTE_DOMAIN"); },
    fcOps: {
      ensureFunction: async () => { calls.push("function"); },
      ensureHttpTrigger: async () => { calls.push("trigger"); return { internetUrlDisabled: true }; },
      ensureCustomDomain: async () => "http://safe.origins.test",
    },
  } as any, { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "app-a", appType: "static_web", fcFunctionName: "fn", ossObjectName: "code.zip" }),
  (error: any) => error.statusCode === 503 && error.code === "origin_security_unavailable");
  assert.deepEqual(calls, []);
});


test("canonical code allocation rejects corrupt identity before mint", async () => {
  let minted = 0;
  const deps = { mintUploadUrl: async () => { minted++; return "https://upload.test"; } };
  const target = { appId: "app-1", slug: "renamed", appCode: "a-p35cg2kk6bh3", functionNamingMode: "app_code" as const, region: "cn-hangzhou" };
  assert.equal((await startDeploy(deps, target)).fcFunctionName, target.appCode);
  for (const bad of [{ fcFunctionName: "foreign" }, { appCode: "invalid" }, { functionNamingMode: null }, { functionNamingMode: "unknown" }]) {
    await assert.rejects(() => startDeploy(deps, { ...target, ...bad } as any), /invalid app function identity/);
  }
  assert.equal(minted, 1);
});

test("canonical code finalize rejects mismatch before provider writes", async () => {
  const calls: any[] = [];
  const deps = { fcOps: {
    ensureFunction: async (name: string) => { calls.push(name); },
    ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
    ensureCustomDomain: async (name: string, host: string, target: any) => { calls.push([name, host, target.appCode]); return `http://${host}`; },
  } };
  const input = { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "renamed", appCode: "a-p35cg2kk6bh3", functionNamingMode: "app_code" as const, appType: "static_web", fcFunctionName: "a-p35cg2kk6bh3", ossObjectName: "apps/app-1/code.zip" };
  await assert.rejects(() => finalizeDeploy(deps, { ...input, fcFunctionName: "foreign" }), /invalid app function identity/);
  assert.deepEqual(calls, []);
  assert.equal((await finalizeDeploy(deps, input)).fcEndpoint, "http://a-p35cg2kk6bh3.origins.test");
  assert.deepEqual(calls, [input.appCode, [input.appCode, "a-p35cg2kk6bh3.origins.test", input.appCode]]);
});

test("teardown selects code function and exact origin before any destructive call", async () => {
  const prev = process.env.APPS_FC_ROUTE_DOMAIN;
  process.env.APPS_FC_ROUTE_DOMAIN = "origins.test";
  try {
    const { teardownAppResources } = await import("../../src/lib/provisioning/app-delete.js");
    const calls: string[] = [];
    const deps = { fcOps: { deleteHttpTrigger: async (n: string) => { calls.push("trigger:" + n); }, deleteFunction: async (n: string) => { calls.push("function:" + n); }, deleteCustomDomain: async (n: string) => { calls.push("domain:" + n); } }, deleteOssObject: async (n: string) => { calls.push("artifact:" + n); } };
    const input = { appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "renamed", appCode: "a-p35cg2kk6bh3", functionNamingMode: "app_code" as const, fcFunctionName: "a-p35cg2kk6bh3", fcEndpoint: "http://a-p35cg2kk6bh3.origins.test" };
    await teardownAppResources(deps, input);
    assert.deepEqual(calls, ["trigger:a-p35cg2kk6bh3", "function:a-p35cg2kk6bh3", "domain:a-p35cg2kk6bh3.origins.test", "artifact:apps/3f1c9a2e-0000-4000-8000-000000000abc/code.zip"]);
    for (const corrupt of [{ fcFunctionName: "foreign" }, { appCode: "p35cg2kk6bh3" }, { fcEndpoint: "http://a-000000000000.origins.test" }, { fcEndpoint: "https://external.example" }]) {
      calls.length = 0;
      await assert.rejects(() => teardownAppResources(deps, { ...input, ...corrupt }));
      assert.deepEqual(calls, []);
    }
    calls.length = 0;
    await teardownAppResources(deps, { appId: input.appId, slug: "renamed" });
    assert.equal(calls[1], "function:tc-app-3f1c9a2e-0000-4000-8000-000000000abc");
  } finally { if (prev === undefined) delete process.env.APPS_FC_ROUTE_DOMAIN; else process.env.APPS_FC_ROUTE_DOMAIN = prev; }
});

test("legacy external endpoint teardown never deletes a guessed managed domain", async () => {
 const prev=process.env.APPS_FC_ROUTE_DOMAIN;process.env.APPS_FC_ROUTE_DOMAIN="origins.test";
 try {
  const {teardownAppResources}=await import("../../src/lib/provisioning/app-delete.js");const calls:string[]=[];
  await teardownAppResources({fcOps:{deleteFunction:async n=>{calls.push(n);},deleteCustomDomain:async n=>{calls.push(n);}}},{appId:"3f1c9a2e-0000-4000-8000-000000000abc",slug:"renamed",fcEndpoint:"https://old.fcapp.run"});
  assert.deepEqual(calls,["tc-app-3f1c9a2e-0000-4000-8000-000000000abc"]);
 }finally{if(prev===undefined)delete process.env.APPS_FC_ROUTE_DOMAIN;else process.env.APPS_FC_ROUTE_DOMAIN=prev;}
});

test("finalize converges the minimum instance count to start.alwaysOn on every deploy", async () => {
  const declaration = (alwaysOn?: boolean) => ({
    build: { kind: "node" as const, output: ".output" },
    start: { fcRuntime: "custom.debian10", command: ["node"], args: ["s.mjs"], port: 9000, layers: [], ...(alwaysOn === undefined ? {} : { alwaysOn }) },
  });
  for (const [alwaysOn, expected] of [[true, 1], [false, 0], [undefined, 0]] as const) {
    const calls: Array<[string, number]> = [];
    await finalizeDeploy(
      {
        fcOps: {
          ensureFunction: async () => {},
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
          setMinInstances: async (fn: string, n: number) => { calls.push([fn, n]); return { changed: true }; },
        },
      } as any,
      {
        appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "demo", appType: "static_web",
        fcFunctionName: "tc-app-1", ossObjectName: "apps/app-1/code.zip", declaration: declaration(alwaysOn),
      },
    );
    assert.deepEqual(calls, [["tc-app-1", expected]], `alwaysOn=${alwaysOn}`);
  }
});

test("a failure to set the minimum instance count does not fail a deploy that is otherwise live", async () => {
  const warn = console.warn; const warned: string[] = [];
  console.warn = (m: string) => { warned.push(String(m)); };
  try {
    const out = await finalizeDeploy(
      {
        fcOps: {
          ensureFunction: async () => {},
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
          setMinInstances: async () => { throw new Error("AccessDenied"); },
        },
      } as any,
      {
        appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "demo", appType: "static_web",
        fcFunctionName: "tc-app-1", ossObjectName: "apps/app-1/code.zip",
        declaration: { build: { kind: "node", output: ".output" }, start: { fcRuntime: "custom.debian10", command: ["node"], args: ["s.mjs"], port: 9000, layers: [], alwaysOn: true } },
      },
    );
    assert.equal(out.fcEndpoint, "http://demo-76af539e.origins.test");
    assert.ok(warned.some((m) => /minimum instances to 1.*AccessDenied/.test(m)), warned.join("\n"));
  } finally { console.warn = warn; }
});

test("finalizeDeploy verifies the ZIP before migrations, password rotation and FC writes", async () => {
  const calls: string[] = [];
  const migrations = [{ name: "0001_tasks.sql", sql: "create table t (id int);" }];
  let corrupt = true;
  const deps: Parameters<typeof finalizeDeploy>[0] = {
    verifyStagedZip: async () => {
      calls.push("verifyStagedZip");
      if (corrupt) throw new ApiError(422, "invalid_deploy_artifact", "Invalid archive");
      return "123";
    },
    appsAdminUrl: "postgres://host:5432/postgres",
    env: {
      APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
      APPS_SQL_WORKBENCH_CONTROL_URL: "postgres://host/control",
      APPS_SQL_WORKBENCH_COORDINATION_KEY: "test-coordination-key",
      APPS_SQL_WORKBENCH_READER_KEY: "12".repeat(32),
    },
    runMigrations: async (adminUrl, params) => {
      calls.push("runMigrations");
      assert.equal(adminUrl, "postgres://host:5432/postgres");
      assert.deepEqual(params.migrations, migrations);
      assert.equal(params.gitCommitSha, "a".repeat(40));
      assert.equal(params.orgId, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
      assert.match(params.workbenchReaderPassword ?? "", /^[A-Za-z0-9_-]{43}$/);
      return { applied: ["0001_tasks.sql"] };
    },
    provisionDb: async (_adminUrl, params) => {
      calls.push("provisionDb");
      assert.match(params.workbenchReaderPassword ?? "", /^[A-Za-z0-9_-]{43}$/);
      return { schema: "app_demo", role: "app_role", database: "tc_org_x", connectionString: "postgres://app_role:pw@host:5432/tc_org_x" };
    },
    fcOps: {
      ensureFunction: async (_name, args) => {
        assert.equal(args.verifiedStagingChecksum, "123");
        calls.push("ensureFunction");
      },
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
      ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
    },
  };
  const input: Parameters<typeof finalizeDeploy>[1] = {
    appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    appType: "data_app", fcFunctionName: "tc-app-1", ossObjectName: "k",
    declaration: { build: { kind: "python" as const, output: "." }, start: { fcRuntime: "custom.debian12", command: ["python3"], args: ["app.py"], port: 8088 } },
    migrations, gitCommitSha: "a".repeat(40),
  };
  await assert.rejects(finalizeDeploy(deps, input), { code: "invalid_deploy_artifact" });
  assert.deepEqual(calls, ["verifyStagedZip"]);
  corrupt = false;
  calls.length = 0;
  await finalizeDeploy(deps, input);
  assert.deepEqual(calls, ["verifyStagedZip", "runMigrations", "provisionDb", "ensureFunction"]);
});

test("a failed migration stops finalize before the live function's password or code changes", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        appsAdminUrl: "postgres://host:5432/postgres",
        runMigrations: async () => { throw Object.assign(new Error("migration 0001_x.sql failed"), { code: "migration_failed" }); },
        provisionDb: async () => { throw new Error("must not rotate the password"); },
        fcOps: {
          ensureFunction: async () => { throw new Error("must not touch the function"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      },
      {
        appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        appType: "data_app", fcFunctionName: "tc-app-1", ossObjectName: "k",
        migrations: [{ name: "0001_x.sql", sql: "nonsense" }],
      },
    ),
    /migration 0001_x\.sql failed/,
  );
});

test("no migrations leaves finalize exactly as before", async () => {
  const calls: string[] = [];
  await finalizeDeploy(
    {
      appsAdminUrl: "postgres://host:5432/postgres",
      runMigrations: async () => { throw new Error("must not be called"); },
      provisionDb: async () => { calls.push("provisionDb"); return { schema: "s", role: "r", database: "d", connectionString: "postgres://r:pw@host:5432/d" }; },
      fcOps: {
        ensureFunction: async () => { calls.push("ensureFunction"); },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
    },
    {
      appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      appType: "data_app", fcFunctionName: "tc-app-1", ossObjectName: "k", migrations: [],
    },
  );
  assert.deepEqual(calls, ["provisionDb", "ensureFunction"]);
});

test("an app with no database refuses a migrations/ folder instead of ignoring it", async () => {
  await assert.rejects(
    () => finalizeDeploy(
      {
        runMigrations: async () => { throw new Error("must not be called"); },
        fcOps: {
          ensureFunction: async () => { throw new Error("must not be called"); },
          ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
          ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
        },
      },
      {
        appId: "3f1c9a2e-0000-4000-8000-000000000abc", slug: "demo", appType: "static_web",
        fcFunctionName: "tc-app-1", ossObjectName: "k", migrations: [{ name: "0001_x.sql", sql: "select 1" }],
      },
    ),
    (e: any) => e.code === "app_has_no_database" && e.statusCode === 409,
  );
});

const STATIC_INPUT = {
  appId: "3f1c9a2e-0000-4000-8000-000000000abc",
  slug: "demo",
  appType: "static_web",
  fcFunctionName: "tc-app-3f1c9a2e-0000-4000-8000-000000000abc",
  ossObjectName: "apps/x/code.zip",
};

test("finalize waits for the function to be ready before publishing its endpoint", async () => {
  const order: string[] = [];
  const out = await finalizeDeploy({
    fcOps: {
      ensureFunction: async () => { order.push("ensureFunction"); },
      waitUntilReady: async () => { order.push("waitUntilReady"); return { status: "ready" }; },
      ensureHttpTrigger: async () => { order.push("trigger"); return { internetUrlDisabled: true as const }; },
      ensureCustomDomain: async (_fn, domain) => { order.push("domain"); return `http://${domain}`; },
    },
  }, STATIC_INPUT);
  assert.deepEqual(order, ["ensureFunction", "waitUntilReady", "trigger", "domain"]);
  assert.deepEqual(out, { fcEndpoint: "http://demo-3f1c9a2e.origins.test" });
});

test("finalize fails with FC's reason when the function cannot start, and publishes nothing", async () => {
  let published = false;
  await assert.rejects(
    () => finalizeDeploy({
      fcOps: {
        ensureFunction: async () => {},
        waitUntilReady: async (name) => { throw new FunctionNotReadyError(name, "ImagePullFailed: manifest unknown"); },
        ensureHttpTrigger: async () => { published = true; return { internetUrlDisabled: true as const }; },
        ensureCustomDomain: async (_fn, domain) => { published = true; return `http://${domain}`; },
      },
    }, STATIC_INPUT),
    (e: any) => e.statusCode === 502 && e.code === "function_start_failed" && /ImagePullFailed/.test(e.message),
  );
  assert.equal(published, false);
});

test("finalize still goes live when the wait times out or the state cannot be read", async () => {
  for (const waitUntilReady of [
    async () => ({ status: "timeout", reason: "slow pull" }),
    async () => { throw new Error("getFunction 500"); },
  ]) {
    const out = await finalizeDeploy({
      fcOps: {
        ensureFunction: async () => {},
        waitUntilReady,
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
        ensureCustomDomain: async (_fn, domain) => `http://${domain}`,
      },
    }, STATIC_INPUT);
    assert.deepEqual(out, { fcEndpoint: "http://demo-3f1c9a2e.origins.test" });
  }
});

test("a durable database password reaches migrations and provisioning without rotation", async () => {
  const appId = "3f1c9a2e-0000-4000-8000-000000000abc";
  let migrated = false;
  await finalizeDeploy({
    appsAdminUrl: "postgres://host/postgres",
    genPassword: () => assert.fail("must not rotate"),
    runMigrations: async (_, p) => {
      migrated = p.databasePassword === "stable";
      return { applied: [] };
    },
    provisionDb: async (_, p) => {
      assert.ok(migrated && p.password === "stable" && p.preserveExistingPassword);
      return { schema: "app_demo", role: "app_role", database: "db", connectionString: "postgres://app_role:stable@host/db" };
    },
    fcOps: {
      ensureFunction: async (_, args) => { assert.ok(args.env.DATABASE_URL.includes(":stable@")); },
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
      ensureCustomDomain: async (_, domain) => "http://" + domain,
    },
  }, { appId, slug: "demo", orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", appType: "data_app",
    fcFunctionName: "tc-app-" + appId, ossObjectName: "apps/a/code.zip", databasePassword: "stable",
    migrations: [{ name: "0001_init.sql", sql: "select 1" }] });
});
