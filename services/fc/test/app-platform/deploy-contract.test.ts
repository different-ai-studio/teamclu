/**
 * The app platform's deploy / teardown / logs wiring, driven end to end
 * against an in-memory provider. Exercises `src/lib/app-platform/deps.ts` and
 * the undeploy deps exactly as the business repository and the heartbeat get
 * them — only the cloud underneath is swapped.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { resourceTarget } from "../../src/lib/app-environments/resources.js";
import { setAppPlatformForTests } from "../../src/lib/app-platform/index.js";
import {
  makeAppLogsDeps,
  makeDeployDeps,
  makeTeardownDeps,
  resetAppPlatformDepsForTests,
} from "../../src/lib/app-platform/deps.js";
import { teardownAppResources } from "../../src/lib/provisioning/app-delete.js";
import { makeAppUndeployDeps } from "../../src/lib/provisioning/app-undeploy-config.js";
import { createFakeAppPlatform, type FakeAppPlatformOptions } from "../fixtures/app-platform/fake.js";
import { installOriginEnv } from "../fixtures/apps-origin-auth/config.js";

const APP_ID = "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f";
const SLUG = "demo";

let restoreOrigin: () => void;
let savedOriginMode: string | undefined;

beforeEach(() => {
  restoreOrigin = installOriginEnv();
  savedOriginMode = process.env.APPS_FC_ORIGIN_MODE;
  delete process.env.APPS_FC_ORIGIN_MODE;
});

afterEach(() => {
  setAppPlatformForTests(null);
  resetAppPlatformDepsForTests();
  restoreOrigin();
  if (savedOriginMode === undefined) delete process.env.APPS_FC_ORIGIN_MODE;
  else process.env.APPS_FC_ORIGIN_MODE = savedOriginMode;
});

function useFake(options: FakeAppPlatformOptions = {}) {
  const fake = createFakeAppPlatform(options);
  setAppPlatformForTests(() => ({ platform: fake.platform }));
  resetAppPlatformDepsForTests();
  return fake;
}

function deployDeps() {
  const deps = makeDeployDeps();
  assert.ok("startDeploy" in deps, `deploy should be available, got ${JSON.stringify(deps)}`);
  return deps;
}

test("start → finalize → teardown runs through the provider", async () => {
  const { platform, state } = useFake({ region: "cn-fake-1" });
  const deps = deployDeps();

  const started = await deps.startDeploy({ appId: APP_ID, slug: SLUG, region: "ignored-region", buildKind: "node" } as any);
  // The platform region wins over whatever the caller asked for.
  assert.equal(started.fcRegion, platform.region);
  assert.equal(started.ossObjectName, `apps/${APP_ID}/code.zip`);
  assert.match(started.presignedPut!, /^https:\/\/fake-apps-bucket\.oss\.fake\/apps\/.+\?expires=1800$/);
  assert.deepEqual(state.presignedKeys, [`apps/${APP_ID}/code.zip`]);

  const { fcEndpoint } = await deps.finalizeDeploy({
    appId: APP_ID,
    slug: SLUG,
    appType: "static_web",
    fcFunctionName: started.fcFunctionName,
    ossObjectName: started.ossObjectName!,
  });

  const fn = state.functions.get(started.fcFunctionName);
  assert.ok(fn, "the function was created");
  assert.equal(fn.ossObjectName, `apps/${APP_ID}/code.zip`);
  assert.equal(fn.env.NODE_ENV, "production");
  // The function points at the log destination the provisioner ensured first.
  assert.equal(state.logStoreEnsured, true);
  assert.deepEqual(fn.options.logs?.(), { project: "fake-project", logstore: "fake-logstore" });
  assert.ok(fn.options.originAuth, "entrypoint operations carry the origin credentials");
  assert.ok(state.httpTriggers.has(started.fcFunctionName));
  const [domain] = [...state.customDomains.keys()];
  assert.equal(state.customDomains.get(domain), started.fcFunctionName);
  assert.ok(domain.endsWith(".origins.test"), `route host under the route domain, got ${domain}`);
  assert.equal(fcEndpoint, `http://${domain}`);
  assert.deepEqual(state.calls.filter(c => !c.startsWith("presignPut")), [
    `ensureFunction ${started.fcFunctionName}`,
    `waitUntilReady ${started.fcFunctionName}`,
    `ensureHttpTrigger ${started.fcFunctionName}`,
    `ensureCustomDomain ${started.fcFunctionName} ${domain}`,
    // Applied on every deploy so the declaration, not a console edit, decides.
    `setMinInstances ${started.fcFunctionName} 0`,
  ]);

  const { teardownDeps } = makeTeardownDeps();
  assert.ok(teardownDeps);
  await teardownAppResources(
    { ...teardownDeps },
    { appId: APP_ID, slug: SLUG, fcFunctionName: started.fcFunctionName, fcEndpoint },
  );
  assert.equal(state.functions.size, 0);
  assert.equal(state.httpTriggers.size, 0);
  assert.equal(state.customDomains.size, 0);
  assert.deepEqual(state.deletedObjects, [`apps/${APP_ID}/code.zip`]);
});

test("the heartbeat's undeploy deps reach the same provider", async () => {
  const { state } = useFake();
  const deps = makeAppUndeployDeps();
  assert.ok(deps.deleteFunction && deps.deleteHttpTrigger && deps.deleteArtifact);
  await deps.deleteHttpTrigger!("tc-app-x");
  await deps.deleteFunction!("tc-app-x");
  await deps.deleteArtifact!("apps/x/code.zip");
  assert.deepEqual(state.calls, [
    "deleteHttpTrigger tc-app-x",
    "deleteFunction tc-app-x",
    "DeleteObjectCommand apps/x/code.zip",
  ]);
});

test("a provider that cannot be resolved names the reason", () => {
  setAppPlatformForTests(() => ({ error: "APPS_OSS_BUCKET is not set" }));
  resetAppPlatformDepsForTests();
  assert.deepEqual(makeDeployDeps(), { deployUnavailableReason: "APPS_OSS_BUCKET is not set" });
  assert.deepEqual(makeTeardownDeps(), {});
  assert.deepEqual(makeAppUndeployDeps(), {});
  assert.deepEqual(makeAppLogsDeps(), { appLogsUnavailableReason: "APPS_OSS_BUCKET is not set" });
});

test("no compute endpoint: deploy and teardown refuse, the artifact can still be removed on undeploy", async () => {
  const { state } = useFake({ computeConfigured: false });
  assert.match(String((makeDeployDeps() as any).deployUnavailableReason), /FC endpoint is not configured/);
  assert.deepEqual(makeTeardownDeps(), {});
  const undeploy = makeAppUndeployDeps();
  assert.equal(undeploy.deleteFunction, undefined);
  await undeploy.deleteArtifact!("apps/x/code.zip");
  assert.deepEqual(state.deletedObjects, ["apps/x/code.zip"]);
});

test("logs unavailable: deploy still works, without a log destination", async () => {
  const { state } = useFake({ logsUnavailable: "APPS_SLS_PROJECT is not set" });
  assert.deepEqual(makeAppLogsDeps(), { appLogsUnavailableReason: "APPS_SLS_PROJECT is not set" });
  const deps = deployDeps();
  const started = await deps.startDeploy({ appId: APP_ID, slug: SLUG, region: "x", buildKind: "node" } as any);
  await deps.finalizeDeploy({
    appId: APP_ID,
    slug: SLUG,
    appType: "static_web",
    fcFunctionName: started.fcFunctionName,
    ossObjectName: started.ossObjectName!,
  });
  assert.equal(state.functions.get(started.fcFunctionName)?.options.logs?.(), undefined);
});

test("logs are read through the provider", async () => {
  const { state } = useFake();
  const { appLogs } = makeAppLogsDeps();
  assert.ok(appLogs);
  const result = await appLogs({ functionName: "tc-app-x", sinceMinutes: 5, limit: 10, kind: "app" } as any);
  assert.ok(Array.isArray((result as any).entries ?? []));
  assert.equal(state.logStoreEnsured, false, "reading logs never provisions the store");
});

test("staged archive teardown pages exact reservations using the account they were uploaded to", async () => {
  const { cleanupStagedAppArchives } = await import("../../src/lib/app-platform/deps.js");
  const { cleanupAppDeployment } = await import("../../src/lib/provisioning/app-undeploy.js");
  const deletions: { profile: string | null; keys: string[] }[] = [];
  const otherApp = "55555555-5555-4555-8555-555555555555";
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rows = Array.from({ length: 103 }, (_, index) => ({
    id: id(index + 1), app_id: APP_ID, kind: "deploy",
    snapshot: { archiveAttemptId: id(index + 500), infraProfile: index % 2 ? "second-region" : null },
  }));
  rows.push({ id: id(104), app_id: otherApp, kind: "deploy", snapshot: { archiveAttemptId: id(800), infraProfile: null } });
  rows.push({ id: id(105), app_id: APP_ID, kind: "delete", snapshot: { archiveAttemptId: id(801), infraProfile: null } });
  const pages: string[] = [];
  const db = { from(table: string) {
    assert.equal(table, "app_lifecycle_operations");
    let page = rows;
    let after = "";
    let limit = 0;
    const q = {
      select: () => q,
      eq(key: "app_id" | "kind", value: string) { page = page.filter(row => row[key] === value); return q; },
      not(key: string) { assert.equal(key, "snapshot->>archiveAttemptId"); return q; },
      order: (key: string) => { assert.equal(key, "id"); return q; },
      limit: (size: number) => { assert.equal(size, 100); limit = size; return q; },
      gt: (key: string, value: string) => { assert.equal(key, "id"); after = value; return q; },
      then(resolve: (result: unknown) => void) {
        pages.push(after);
        resolve({ data: page.filter(row => row.id > after).slice(0, limit), error: null });
      },
    };
    return q;
  } };
  let incomplete = true;
  setAppPlatformForTests(profile => {
    const { platform } = createFakeAppPlatform();
    platform.objectStore.deleteArchives = async keys => {
      if (profile === "second-region" && incomplete) throw Object.assign(new Error("batch failure"), { code: "Incomplete" });
      deletions.push({ profile: profile ?? null, keys });
    };
    return { platform };
  });
  const legacy: string[] = [];
  const fakeUndeploy = {
    deleteHttpTrigger: async () => {},
    deleteFunction: async () => {},
    deleteArtifact: async (key: string) => { legacy.push(key); },
    deleteStagedArchives: (appId: string) => cleanupStagedAppArchives(db, appId),
  };
  const snapshot = { appId: APP_ID, slug: SLUG, functionName: null, oauthClientId: null, originDomain: null };
  const partial = await cleanupAppDeployment(fakeUndeploy, snapshot, {}, async () => {});
  assert.deepEqual(partial.artifact, { status: "failed", error: "Incomplete" });
  assert.deepEqual(legacy, []);
  assert.deepEqual(pages, [""]);
  incomplete = false;
  pages.length = 0;
  deletions.length = 0;
  const retry = await cleanupAppDeployment(fakeUndeploy, snapshot, partial, async () => {});
  assert.equal(retry.artifact?.status, "succeeded");
  assert.deepEqual(pages, ["", id(100)]);
  assert.deepEqual(legacy, [`apps/${APP_ID}/code.zip`]);
  const expected = rows.filter(row => row.app_id === APP_ID && row.kind === "deploy")
    .map(row => `${row.snapshot.infraProfile}/apps/${APP_ID}/deploys/${row.snapshot.archiveAttemptId}/code.zip`).sort();
  assert.deepEqual(deletions.flatMap(({ profile, keys }) => keys.map(key => `${profile}/${key}`)).sort(), expected);
});

test("permanent App deletion resweeps staged ZIP reservations after an uninstall", async () => {
  const { appsRepo, appsSupabase } = await import("../fixtures/apps-repository.js");
  const { platform } = useFake();
  const calls: string[] = [];
  platform.objectStore.deleteArchives = async keys => { calls.push(...keys); };
  const db = appsSupabase({ appInsertId: APP_ID, appInsertDefaults: { app_code: "a-p35cg2kk6bh3", provision_status: "ready" } });
  const repo = appsRepo(db);
  const app = await repo.createApp({ teamId: "team-1", name: "Archive sweeper", type: "static_web", localOnly: true });
  await db.from("apps").update({
    fc_status: "uninstalled", undeploy_operation: { status: "succeeded" },
    function_naming_mode: "app_code", fc_function_name: app.appCode,
  }).eq("id", app.id);
  const previousAttempt = "00000000-0000-4000-8000-000000000009";
  await db.from("app_lifecycle_operations").insert({
    id: "00000000-0000-4000-8000-000000000008", app_id: APP_ID, kind: "deploy", status: "succeeded",
    snapshot: { archiveAttemptId: previousAttempt, infraProfile: null },
  });
  assert.equal(await repo.deleteApp(APP_ID), true);
  assert.deepEqual(calls, [`apps/${APP_ID}/deploys/${previousAttempt}/code.zip`]);
});

test("bound SLS destination survives a transient outage and retries on the next deployment", async () => {
  const { platform, state } = useFake();
  const destination = { project: "fake-project", logstore: "fake-logstore" };
  const ops = platform.logs?.ops;
  assert.ok(ops);
  let attempts = 0;
  ops.ensureLogStore = async () => {
    if (++attempts === 1) throw new Error("transient outage");
  };
  const deps = deployDeps();
  const environmentId = "badcafe0-2222-3333-4444-555555555555";
  const placement = { account_id: "123", region: platform.region, infra_profile: null, generation: 1,
    is_exclusive: true, subpath: "" };
  const resources = await resourceTarget({ appId: APP_ID, environmentId, mode: "active" }, null, {
    async rpc() {
      return { data: {
        app: { id: APP_ID, slug: SLUG, org_id: "badcafe0-4444-5555-6666-777777777777", infra_profile: null,
          function_naming_mode: "legacy", fc_function_name: "fixture" },
        environmentId, generation: 1, code: "e-k7m2q9vx4n8p", currentDeploymentId: null,
        bindings: [
          { ...placement, purpose: "function_address", external_id: "fixture", resource_locator: "function_address:fixture" },
          { ...placement, purpose: "log", subpath: "fixture", external_id: "fake-project/fake-logstore",
            resource_locator: "log:fake-project/fake-logstore" },
        ],
      }, error: null };
    },
  }, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: platform.region });
  const input = {
    appId: APP_ID, slug: SLUG, appType: "static_web", fcFunctionName: "fixture", ossObjectName: "code.zip",
    requireConfirmedDeployment: true, resources,
  };
  await assert.rejects(deps.finalizeDeploy(input), { code: "log_store_unavailable", providerOutcome: "not_written" });
  assert.equal(attempts, 1);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(makeAppLogsDeps().appLogDestination, destination);

  await deps.finalizeDeploy(input);
  assert.equal(attempts, 2);
  assert.equal(state.calls.filter(c => c.startsWith("ensureFunction")).length, 1);
  assert.deepEqual(state.functions.get("fixture")?.options.logs?.(), destination);
  await deployDeps().finalizeDeploy(input);
  assert.equal(attempts, 2, "successful readiness is reused across requests");
});

test("concurrent deployments share one log store check per profile", async () => {
  const { platform } = useFake();
  const ops = platform.logs?.ops;
  assert.ok(ops);
  let attempts = 0;
  ops.ensureLogStore = async () => { attempts++; };
  const deps = deployDeps();
  await Promise.all(["a", "b"].map(fcFunctionName => deps.finalizeDeploy({
    appId: APP_ID, slug: SLUG, appType: "static_web", fcFunctionName, ossObjectName: "code.zip",
  })));
  assert.equal(attempts, 1);
});
