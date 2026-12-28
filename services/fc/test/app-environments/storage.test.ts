import test from "node:test";
import assert from "node:assert/strict";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { APP_STORAGE_TOKEN_KIND, seal } from "../../src/lib/provisioning/app-secrets.js";
import { buildAppStoragePolicy, makeAppStorageOps } from "../../src/lib/app-platform/aliyun/storage.js";
import { resourceTarget } from "../../src/lib/app-environments/resources.js";
import { cleanupAppDeployment } from "../../src/lib/provisioning/app-undeploy.js";
import { createHash } from "node:crypto";
import { cleanupStagedAppArchives } from "../../src/lib/app-platform/deps.js";
import { setAppPlatformForTests } from "../../src/lib/app-platform/index.js";
import { createFakeAppPlatform } from "../fixtures/app-platform/fake.js";
import { listVersions, verifyRemoval } from "../../src/lib/app-platform/aliyun/inventory.js";

const appId = "badcafe0-1111-2222-3333-444444444444";
const environmentId = "badcafe0-2222-3333-4444-555555555555";
const attempt = "badcafe0-3333-4444-5555-666666666666";
const target = { appId, environmentId, mode: "active" } as const;
const code = "e-k7m2q9vx4n8p";
Object.assign(process.env, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive",
  APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") });
delete process.env.APPS_FC_ENDPOINT;

function fixture(mode: string) {
  const modern = mode === "environment_code";
  const prefix = modern ? "env-files/" + environmentId + "/" : "app-files/" + appId + "/";
  const archive = modern ? "env-deployments/" + environmentId + "/" : "apps/" + appId + "/";
  const app = { id: appId, slug: "managed", app_code: "a-k7m2q9vx4n8p", org_id: "badcafe0-4444-5555-6666-777777777777",
    function_naming_mode: mode, infra_profile: null, fc_function_name: null, fc_region: null, oss_bucket: "files",
    team_id: "team-1", created_by_actor_id: "actor-app-1", storage_quota_bytes: 123,
    default_environment_id: attempt, default_work_environment_id: attempt, multi_environment_enabled_at: null };
  const sharedState = { apps: [app], app_environments: [{ id: environmentId, app_id: appId }, { id: attempt, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: environmentId }],
    app_secret_mode: [{ singleton: true, enabled: false }],
    app_secrets: [{ id: "s", app_environment_id: environmentId, encryption_version: 1, credential_revision: 1,
      revoked_at: null, app_id: appId, kind: APP_STORAGE_TOKEN_KIND, ciphertext: seal(APP_STORAGE_TOKEN_KIND, "fixture") }] };
  const client = appsSupabase({ sharedState });
  const rpc = client.rpc.bind(client);
  const binding = { account_id: "123", region: "cn-hangzhou", generation: 1, infra_profile: null, is_exclusive: true };
  const bindings = [
    { ...binding, purpose: "storage", external_id: "files", resource_locator: "oss:files", subpath: prefix },
    { ...binding, purpose: "artifact", external_id: "archive", resource_locator: "oss:archive", subpath: archive },
  ];
  let pins = 0;
  client.rpc = async (name, args) => {
    if (name === "runtime_entry") {
      assert.equal(args.p_environment, null);
      return {data:{id:appId, initial_environment_id:environmentId, app_environment_id:environmentId, session_version:"0", multi:false}};
    }
    if (name === "read_app_environment_resources") {
      assert.equal(args.p_environment, environmentId);
      return { data: { app, code, environmentId, generation: 2, bindings, currentDeploymentId: null }, error: null };
    }
    if (name === "reserve_environment_storage") {
      assert.equal(args.p_pin.prefix, prefix);
      assert.equal(args.p_pin.bucket, "files");
      pins++;
      return { data: null, error: null };
    }
    return rpc(name, args);
  };
  const keys: string[] = [];
  function record(bucket: string, key: string) {
    assert.equal(bucket, "files");
    assert.ok(pins > 0);
    keys.push(key);
  }
  const repo = appsRepo(client, { appStorage: {
    async verifyBucket() {}, bucketFor: () => "files", measure(...args) { record(args[0], args[1]); return { bytes: 5 }; },
    list(...args) { record(args[0], args[1]); return { items: [], folders: [] }; },
    signUpload: record, signDownload: record, remove: record, removePrefix: record,
    head(...args) { record(args[0], args[1]); return { size: 1 }; },
    assume(app, _, resources) {
      assert.equal(app.id, appId);
      return JSON.parse(buildAppStoragePolicy("files", app.id, resources));
    },
  } });
  return { repo, sharedState, client, app, bindings, keys, prefix, archive, pins: () => pins, resources: () => resourceTarget(target, attempt, client) };
}

test("a1_resources human files, quota and a pre-existing runtime token stay on the initial environment", async () => {
  for (const mode of ["legacy", "app_code", "environment_code"]) {
    const { repo, keys, prefix, pins, bindings } = fixture(mode);
    assert.equal(await repo.mintAppStorageCredentials(appId, "wrong"), null);
    assert.equal(pins(), 0);
    const { credentials } = await repo.mintAppStorageCredentials(appId, "fixture");
    assert.deepEqual(credentials.Statement[0].Resource, ["acs:oss:*:*:files/" + prefix + "*"]);
    assert.deepEqual(credentials.Statement[1].Condition.StringLike["oss:Prefix"], [prefix + "*"]);
    await repo.listAppFiles(appId, { prefix: "tmp" });
    await repo.createAppFileUploadUrl(appId, { path: "x" });
    await repo.createAppFileDownloadUrl(appId, "x");
    await repo.deleteAppFile(appId, "x");
    await repo.deleteAppFolder(appId, "tmp");
    await repo.refreshAppStorageUsage(appId);
    await repo.purgeAppFiles(appId);
    assert.deepEqual(keys, ["", "tmp/", "x", "x", "x", "x", "tmp/", "", ""].map(k => prefix + k));
    bindings[0].subpath = "app-files/";
    await assert.rejects(repo.purgeAppFiles(appId), { code: "app_environment_unavailable" });
    await assert.rejects(repo.mintAppStorageCredentials(appId, "fixture"), { code: "app_environment_unavailable" });
  }
});

test("a1_resources no unverified FC, root ZIP or files are removed from an active environment", async () => {
  const { resources } = fixture("environment_code");
  const calls: string[] = [];
  const remove = async (key: string) => { calls.push(key); };
  await cleanupAppDeployment({ resources: await resources(), deleteHttpTrigger: remove, deleteCustomDomain: remove,
    deleteFunction: remove, deleteArtifact: remove, deleteStagedArchives: remove }, {
    appId, slug: "managed", functionName: code, originDomain: null, oauthClientId: null,
  }, {}, async () => {});
  assert.deepEqual(calls, [appId]);
});

test("a1_resources cleanup intersects current versions with exact manifests and rejects foreign attempts", async t => {
  t.after(() => setAppPlatformForTests(null));
  for (const mode of ["legacy", "app_code", "environment_code"]) {
    const { resources, archive } = fixture(mode);
    const r = await resources();
    const modern = mode === "environment_code";
    const object = (modern ? "" : "deploys/") + attempt + "/code.zip";
    const original = { prefix: archive, object: "code.zip", latest: true, deleted: false, version: "original" };
    const binding = r.bindings.find(b => b.purpose === "artifact")!;
    binding.manager = modern ? "platform" : "legacy";
    binding.evidence = { version: createHash("sha256").update(JSON.stringify([JSON.stringify(original)])).digest("hex") };
    const staged = { prefix: archive, object, latest: true, deleted: false };
    const records = [{ environment_id: environmentId, attempt_id: attempt, snapshot: { archiveAttemptId: attempt } }];
    const query = { select: () => query, eq: () => query, not: () => query, order: () => query,
      limit: () => ({ data: records, error: null }) };
    const admin = { from: () => query, async rpc() { return { error: null }; } };
    const removed: string[] = [];
    const { platform } = createFakeAppPlatform({ bucket: "archive", region: r.region });
    platform.inventory = pin => ({
      async storage() { throw Error(); }, async compute() { throw Error(); },
      async versions(bucket, prefix) {
        assert.equal(pin.account, "123");
        assert.equal(bucket, "archive");
        assert.equal(prefix, archive);
        return [original, staged, { ...staged, latest: false }];
      },
    });
    platform.objectStore.deleteArchives = async keys => { removed.push(...keys); };
    setAppPlatformForTests(() => ({ platform }));
    await cleanupStagedAppArchives(admin, appId, undefined, r, true);
    assert.deepEqual(removed, modern ? [r.artifactKey] : [archive + "code.zip", r.artifactKey]);
    removed.length = 0;
    staged.deleted = true;
    await cleanupStagedAppArchives(admin, appId, undefined, r);
    assert.deepEqual(removed, []);
    if (!modern) {
      original.version = "replaced";
      await assert.rejects(cleanupStagedAppArchives(admin, appId, undefined, r, true), /versions changed/);
      original.deleted = true;
      await cleanupStagedAppArchives(admin, appId, undefined, r, true);
    }
    records[0].environment_id = appId;
    await assert.rejects(cleanupStagedAppArchives(admin, appId, undefined, r, true), /manifest conflicts/);
    assert.deepEqual(removed, []);
  }
});

test("a1_resources replacement FC or foreign custom domain cannot be removed", async () => {
  const r = await fixture("environment_code").resources();
  r.functionId = "original";
  const fn = { functionName: code, functionId: "replacement", functionArn: "acs:fc:cn-hangzhou:123:functions/" + code };
  const client: any = {
    async getFunction() { return { body: fn }; },
    async getCustomDomain() { return { body: { domainName: "host.test", accountId: "123",
      routeConfig: { routes: [{ functionName: "other" }] } } }; },
  };
  await assert.rejects(verifyRemoval(client, r, "function", code));
  fn.functionId = "original";
  assert.equal(await verifyRemoval(client, r, "function", code), true);
  await assert.rejects(verifyRemoval(client, r, "originDomain", "host.test"));
  client.getFunction = async () => { throw { code: "FunctionNotFound" }; };
  assert.equal(await verifyRemoval(client, r, "function", code), false);
});

test("a1_resources an unbound prefix must be empty and owned by the resolved account", async () => {
  const { bindings, resources } = fixture("environment_code");
  bindings.length = 0;
  const r = await resources();
  let owner = "456";
  let occupied = true;
  const s3: any = { async send(command) {
    assert.equal(command.input.Bucket, r.fileBucket);
    if (command.constructor.name === "GetBucketAclCommand") return { Owner: { ID: owner } };
    if (command.constructor.name === "GetBucketLocationCommand") return { LocationConstraint: "oss-" + r.region };
    assert.equal(command.input.Prefix, r.filePrefix);
    return { IsTruncated: false, DeleteMarkers: occupied ? [{ Key: r.filePrefix + "x", IsLatest: true }] : [] };
  } };
  const ops = makeAppStorageOps({ bucket: "archive", endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
    region: r.region, accessKeyId: "", accessKeySecret: "", forcePathStyle: false }, s3, { commands: {} } as any);
  await assert.rejects(ops.verifyBucket!(r, "storage"));
  owner = "123";
  await assert.rejects(ops.verifyBucket!(r, "storage"), /occupied/);
  occupied = false;
  await ops.verifyBucket!(r, "storage");
  await assert.rejects(ops.removePrefix("files", "env-files/"));
});

test("a1_resources queued uninstall revalidates the operation owner and can retry a failed verification", async () => {
  const { makeUndeployStore } = await import("../../src/lib/app-undeploy-runner.js");
  const { client, app } = fixture("environment_code");
  Object.assign(app, { fc_function_name: code, oauth_client_id: null, fc_endpoint: null });
  const rpc = client.rpc.bind(client);
  const snapshot = { appId, slug: app.slug, functionName: code, originDomain: null, oauthClientId: null, infraProfile: null };
  const op = { id: "op", app_id: appId, environment_id: environmentId, generation: 2, snapshot };
  client.rpc = async (name, args) => {
    if (name === "claim_app_undeploy") return { data: op, error: null };
    if (name === "assert_environment_fence") return { data: null, error: null };
    return rpc(name, args);
  };
  const store = makeUndeployStore(client);
  op.generation++;
  await assert.rejects(store.claim(op.id), { code: "app_environment_unavailable" });
  op.generation--;
  const { resources } = await store.claim(op.id);
  assert.equal(resources.environmentId, environmentId);
  const calls: string[] = [];
  const remove = async (name: string) => { calls.push(name); };
  let drift = true;
  const deps = { resources: { ...resources, functionId: "original" },
    deleteHttpTrigger: remove, deleteFunction: remove, deleteStagedArchives: remove,
    async verifyRemoval() { if (drift) throw new Error("replacement"); return true; } };
  const failed = await cleanupAppDeployment(deps, snapshot, {}, async () => {});
  assert.equal(failed.httpTrigger.status, "failed");
  assert.deepEqual(calls, []);
  drift = false;
  const retry = await cleanupAppDeployment(deps, snapshot, failed, async () => {});
  assert.equal(retry.function.status, "succeeded");
  assert.deepEqual(calls, [code, code, appId]);
});

test("a1_resources four invalid claims leave the queue so the next valid job finishes", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const { makeUndeployStore, runAppUndeployTick } = await import("../../src/lib/app-undeploy-runner.js");
  const { client, app } = fixture("environment_code");
  Object.assign(app, { oauth_client_id: null });
  const queued = ["a","b","c","d","ok"];
  const failures: string[] = [];
  const rpc = client.rpc.bind(client);
  client.rpc = async (name, args) => {
    const id = args.p_operation_id;
    if (name === "claim_app_undeploy") return { data: {
      id, app_id: appId, environment_id: environmentId, generation: 2, lease_owner: "owner-" + id,
      snapshot: { appId: id === "ok" ? appId : attempt, functionName: null, oauthClientId: null },
    }, error: null };
    if (name === "assert_environment_fence") return { data: null, error: null };
    if (name === "fail_environment_undeploy_check") {
      assert.equal(args.p_owner, "owner-" + id);
      assert.equal(args.p_generation, 2);
      failures.push(id);
      queued.splice(queued.indexOf(id), 1);
      return { data: null, error: null };
    }
    return rpc(name, args);
  };
  const finished: string[] = [];
  const store = { ...makeUndeployStore(client),
    list: async () => queued.slice(0, 4).map(id => ({ id })),
    save: async () => {}, finish: async (id: string) => { finished.push(id); } };
  const deps = { deleteStagedArchives: async () => {} };
  await runAppUndeployTick({ store, deps });
  assert.deepEqual(failures, ["a", "b", "c", "d"]);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments),
    failures.map(id => ["Uninstall could not claim or verify an operation", id]));
  await runAppUndeployTick({ store, deps });
  assert.deepEqual(finished, ["ok"]);
});

test("a1_resources partial historical cleanup retries only unchanged live objects", async t => {
  t.after(() => setAppPlatformForTests(null));
  const { archive, resources } = fixture("legacy");
  const r = await resources();
  const binding = r.bindings.find(b => b.purpose === "artifact")!;
  const root = { prefix: archive, object: "code.zip", latest: true, deleted: false, version: "v1" };
  const staged = { ...root, object: "deploys/" + attempt + "/code.zip" };
  const versions = [root, staged];
  binding.manager = "legacy";
  binding.evidence = { version: createHash("sha256").update(JSON.stringify(versions.map(v => JSON.stringify(v)).sort())).digest("hex") };
  const query = { select: () => query, eq: () => query, not: () => query, order: () => query,
    limit: () => ({ data: [{ environment_id: null, snapshot: { archiveAttemptId: attempt } }], error: null }) };
  let saved: Record<string, string>;
  const admin = { from: () => query, async rpc(name, args) {
    assert.equal(name, "pin_environment_archive_cleanup");
    assert.equal(args.p_generation, r.generation);
    assert.equal(saved, undefined);
    saved = args.p_objects;
    return { data: null, error: null };
  }};
  const calls: string[][] = [];
  const { platform } = createFakeAppPlatform({ bucket: "archive", region: r.region });
  platform.inventory = () => ({
    async storage() { throw Error(); }, async compute() { throw Error(); },
    async versions() { return versions; },
  });
  platform.objectStore.deleteArchives = async keys => {
    calls.push(keys);
    if (calls.length === 1) {
      root.latest = false;
      versions.push({ ...root, latest: true, deleted: true, version: "delete-marker" });
      throw Error("partial");
    }
  };
  setAppPlatformForTests(() => ({ platform }));
  const run = () => cleanupStagedAppArchives(admin, appId, undefined, r, true);
  const blocked = { ...admin, rpc: async () => ({ error: { code: "55000" } }) };
  await assert.rejects(cleanupStagedAppArchives(blocked, appId, undefined, r, true), /checkpoint unavailable/);
  assert.deepEqual(calls, []);
  await assert.rejects(run(), /partial/);
  Object.assign(binding.evidence, { cleanupVersions: saved });
  staged.version = "replacement";
  await assert.rejects(run(), /versions changed/);
  staged.version = "v1";
  await run();
  assert.deepEqual(calls, [[archive + "code.zip", archive + staged.object], [archive + staged.object]]);
});

test("a1_resources equal-sized null-version ZIP replacements have distinct evidence", async () => {
  const prefix = "apps/" + appId + "/";
  const scan = (ETag: string) => listVersions({ async send() {
    return { IsTruncated: false, Versions: [
      { Key: prefix + "code.zip", VersionId: "null", IsLatest: true, Size: 42, ETag },
    ] };
  } }, "archive", prefix);
  assert.notEqual((await scan("first"))[0].version, (await scan("second"))[0].version);
  await assert.rejects(scan(""));
});

test("A2 STS renewals keep the initial environment, never the default or a revoked credential", async () => {
  const { repo, sharedState, pins } = fixture("environment_code");
  sharedState.app_secret_mode[0].enabled = true;
  Object.assign(sharedState.app_environments[0], { lifecycle: "active" });
  for (let i = 0; i < 2; i++) assert.ok(await repo.mintAppStorageCredentials(appId, "fixture"));
  assert.equal(pins(), 2);
  Object.assign(sharedState.app_secrets[0], { revoked_at: "now" });
  await assert.rejects(repo.mintAppStorageCredentials(appId, "fixture"));
  assert.equal(pins(), 2);
});

test("B1 uninstall requires an exact empty group inventory after FC denies readback", async () => {
  const r = await fixture("environment_code").resources();
  r.functionId = "original";
  const denied = { statusCode: 403, code: "AccessDenied" };
  let body: any = { functions: [] };
  let calls = 0;
  const client: any = {
    async getFunction() { throw denied; },
    async listFunctions(request: any) {
      calls++;
      assert.equal(request.resourceGroupId, "rg-test");
      assert.equal(request.functionName, code);
      assert.equal(request.limit, 1);
      return { body };
    },
  };
  const check = () => verifyRemoval(client, r, "function", code, "rg-test");
  await assert.rejects(verifyRemoval(client, r, "function", code));
  await assert.rejects(verifyRemoval(client, r, "httpTrigger", code, "rg-test"));
  assert.equal(calls, 0);
  assert.equal(await check(), false);
  assert.equal(calls, 1);
  for (body of [{}, { functions: [], nextToken: "more" }, { functions: [{ functionName: code }] },
    { functions: [{ functionName: "other" }] }]) await assert.rejects(check());
  client.listFunctions = async () => { throw denied; };
  await assert.rejects(check());
  client.getFunction = async () => { throw new Error("timeout"); };
  await assert.rejects(check(), /timeout/);
});
