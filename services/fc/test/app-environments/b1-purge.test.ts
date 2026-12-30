import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appsSupabase } from "../fixtures/apps-repository.js";
import { makeUndeployStore, runAppUndeployTick } from "../../src/lib/app-undeploy-runner.js";
import { entryBinding, acceptLegacySession } from "../../src/lib/app-environments/entry.js";

const appId = randomUUID(),
  environmentId = randomUUID(),
  code = "e-k7m2q9vx4n8p";
const resource = {
  status: "not_deployed",
  environmentId,
  code,
  generation: "9007199254740993",
  initial: false,
  currentDeploymentId: null,
  app: {
    id: appId,
    org_id: randomUUID(),
    slug: "demo",
    app_code: "a-k7m2q9vx4n8p",
    infra_profile: null,
    function_naming_mode: "environment_code",
    fc_function_name: null,
    fc_region: null,
  },
  bindings: [],
};
const job = {
  appId,
  environmentId,
  batchId: randomUUID(),
  owner: randomUUID(),
  operationId: randomUUID(),
  targets: [resource],
  steps: {},
  repository: null,
  oauth: null,
};

test("heartbeat claims only database-selected batches, checkpoints in order and fails closed on identity drift", async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    ALIYUN_ACCOUNT_ID: "123",
    APPS_REGION: "cn-hangzhou",
    APPS_OSS_BUCKET: "archive",
  });
  let candidate = job;
  const calls: string[] = [];
  const db = appsSupabase({ sharedState: { app_lifecycle_operations: [] } });
  db.rpc = async (name: string, args: any) => {
    if (name === "environment_maintenance") return { data: args.p_action === "purge" ? [appId] : [] };
    if (name !== "environment_purge") return { data: [], error: null };
    const { p_action, p_input } = args;
    calls.push(p_action + ":" + (p_input.step ?? ""));
    return { data: p_action === "claim" ? candidate : true, error: null };
  };
  const tick = () => runAppUndeployTick({ store: makeUndeployStore(db), deps: {} });
  assert.equal((await tick()).processed, 1);
  assert.deepEqual(calls, [
    "claim:",
    "start:identity",
    "complete:identity",
    "start:database",
    "complete:database",
    "start:objects",
    "complete:objects",
    "start:repository",
    "complete:repository",
    "start:verify",
    "complete:verify",
    "finish:",
  ]);
  calls.length = 0;
  candidate = { ...job, targets: [{ ...resource, environmentId: randomUUID() }] };
  assert.equal((await tick()).processed, 0);
  assert.ok(!calls.includes("finish:") && !calls.includes("complete:objects"));
  assert.ok(calls.includes("invalid:manifest"));

  calls.length = 0;
  db.rpc = async () => ({ data: [], error: null });
  await tick();
  assert.deepEqual(calls, []);
});

test("permanent initial mapping does not accept a replacement entry", () => {
  assert.equal(acceptLegacySession(appId, randomUUID(), environmentId), false);
  assert.throws(() =>
    entryBinding({
      id: appId,
      app_environment_migrations: {
        phase: "active",
        app_id: appId,
        initial_environment_id: environmentId,
        app_environments: { id: environmentId, app_id: appId, lifecycle: "purged" },
      },
    }),
  );
});

test("version sweeper verifies complete inventory, clears historical versions before delete markers and rechecks emptiness", async () => {
  const { sweepVersions } = await import("../../src/lib/app-environments/purge.js");
  const prefix = "env-files/" + environmentId + "/",
    Key = prefix + "test";
  const deleted: string[] = [];
  let foreign = true;
  const client = {
    async send(c: any) {
      if (c.constructor.name === "DeleteObjectCommand") {
        deleted.push(c.input.VersionId);
        return {};
      }
      if (c.constructor.name === "ListObjectsV2Command") return { IsTruncated: false };
      if (c.constructor.name === "ListMultipartUploadsCommand") return { IsTruncated: false };
      return {
        IsTruncated: false,
        Versions: deleted.includes("v") ? [] : [{ Key, VersionId: "v", IsLatest: false }],
        DeleteMarkers: deleted.includes("d")
          ? []
          : [{ Key: foreign ? "outside" : Key, VersionId: "d", IsLatest: true }],
      };
    },
  };
  await assert.rejects(sweepVersions(client, "files", prefix, AbortSignal.timeout(1000)));
  assert.deepEqual(deleted, []);
  foreign = false;
  await sweepVersions(client, "files", prefix, AbortSignal.timeout(1000));
  assert.deepEqual(deleted, ["v", "d"]);
  await assert.rejects(
    sweepVersions(
      {
        async send() {
          return {};
        },
      },
      "files",
      prefix,
      AbortSignal.timeout(1000),
    ),
  );
});

test("hosted cleanup requires the exact private owner and ID, external remotes are never touched", async () => {
  const { purgeHostedRepository } = await import("../../src/lib/forge/inventory.js");
  const env = { GITEA_URL: "https://git.fixture.invalid", GITEA_TOKEN: "fixture", GITEA_OWNER: "owner" };
  const full_name = "owner/tc-app-" + appId;
  const remote = "https://git.fixture.invalid/" + full_name + ".git";
  let removed = 0,
    mismatch = true;
  const request: any = async (_url: string, opts: any) => {
    if (_url.endsWith("/user")) return Response.json({ is_admin: true });
    if (opts.method === "DELETE") {
      removed++;
      return new Response(null, { status: 204 });
    }
    return removed
      ? new Response(null, { status: 404 })
      : Response.json({
          full_name: mismatch ? "other" : full_name,
          id: 41,
          private: true,
          permissions: { admin: true },
          owner: { login: "owner" },
        });
  };
  const remove = () =>
    purgeHostedRepository(appId, resource.app.org_id, remote, AbortSignal.timeout(1000), env, request, false, {
      provider: env.GITEA_URL,
      id: "41",
    });
  await assert.rejects(remove());
  assert.equal(removed, 0);
  mismatch = false;
  await remove();
  assert.equal(removed, 1);
});

const adminUrl = process.env.TEST_APP_ROLE_RETIREMENT_PG_URL;
test(
  "only the suspended operation may drop dedicated schema and roles, replay checks absence",
  { skip: !adminUrl },
  async () => {
    const { purgeEnvironmentDatabase, suspendEnvironmentRoles } = await import(
      "../../src/lib/provisioning/app-database-retirement.js"
    );
    const { provisionAppPostgres } = await import("../../src/lib/provisioning/app-postgres.js");
    const { pgNames } = await import("../../src/lib/provisioning/pg-name.js");
    const { databaseReservation } = await import("../../src/lib/app-environments/resources.js");
    const { default: postgres } = await import("postgres");
    const profile = {
      APPS_DB_ADMIN_URL: adminUrl,
      APPS_DB_APP_URL: adminUrl,
      APPS_RDS_INSTANCE_ID: "db",
      ALIYUN_ACCOUNT_ID: "123",
      APPS_REGION: "cn-hangzhou",
    };
    const target = { orgId: randomUUID(), appId, slug: "sample" };
    const names = pgNames(target, environmentId);
    const resources = {
      ...target,
      ...names,
      environmentId,
      functionNamingMode: "environment_code" as const,
      databasePin: databaseReservation(names, null, profile),
    };
    const selected = { ...target, resources };
    const conn = await provisionAppPostgres(adminUrl!, { ...selected, password: "fixture" });
    const sql = postgres(conn.connectionString);
    try {
      await sql`create table items(id int)`;
    } finally {
      await sql.end();
    }
    const operation = randomUUID();
    await suspendEnvironmentRoles(selected, profile, operation);
    await assert.rejects(purgeEnvironmentDatabase(selected, profile, randomUUID()));
    await purgeEnvironmentDatabase(selected, profile, operation);
    await purgeEnvironmentDatabase(selected, profile, operation);
    const check = postgres(adminUrl!.replace(/\/postgres$/, "/" + names.database));
    try {
      const [row] = await check`select to_regnamespace(${names.schema}) as ns,to_regrole(${names.role}) as login`;
      assert.deepEqual([row.ns, row.login], [null, null]);
    } finally {
      await check.end();
    }
  },
);

test("only whole-app jobs may invoke the hosted repository adapter, verification is read-only", async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    ALIYUN_ACCOUNT_ID: "123",
    APPS_REGION: "cn-hangzhou",
    APPS_OSS_BUCKET: "archive",
  });
  const calls: boolean[] = [];
  const data = {
    ...job,
    environmentId: environmentId as string | null,
    repository: { hosted: true, remote: "https://fixture.invalid/repo", provider: "https://fixture.invalid", id: "41" },
  };
  const db = appsSupabase({ sharedState: { app_lifecycle_operations: [] } });
  db.rpc = async (name: string, args: any) => ({
    data: name === "environment_maintenance" && args.p_action === "purge" ? [appId] : name === "environment_purge" ? (args.p_action === "claim" ? data : true) : [],
    error: null,
  });
  const tick = () =>
    runAppUndeployTick({
      store: makeUndeployStore(db, async (_app, _org, _url, _signal, _env, _fetch, verify) => {
        calls.push(!!verify);
      }),
      deps: {},
    });
  assert.equal((await tick()).processed, 0);
  assert.deepEqual(calls, []);
  data.environmentId = null;
  assert.equal((await tick()).processed, 1);
  assert.deepEqual(calls, [false, true]);
  data.repository.hosted = false;
  await tick();
  assert.deepEqual(calls, [false, true]);
});

test("an initial tombstone blocks stale runtime responses without blocking explicit siblings", async () => {
  const { servingEntry } = await import("../../src/lib/app-environments/entry.js");
  const sibling = randomUUID();
  const row = {
    id: appId,
    multi_environment_enabled_at: "2026",
    app_environment_migrations: {
      initial_environment_id: environmentId,
      app_environments: { id: environmentId, lifecycle: "purged" },
    },
  };
  const db = {
    async rpc(_: string, args: any) {
      return {
        data: {
          id: appId,
          app_environment_id: args.p_environment ?? environmentId,
          initial_environment_id: environmentId,
          code,
          session_version: "0",
          multi: true,
        },
      };
    },
  };
  assert.equal(await servingEntry(db, row), null);
  assert.equal(await servingEntry(db, row, environmentId), null);
  assert.equal((await servingEntry(db, row, sibling))?.binding.environmentId, sibling);
});

test("a replacement repository never receives a replayed delete", async () => {
  const { purgeHostedRepository } = await import("../../src/lib/forge/inventory.js");
  const env = { GITEA_URL: "https://git.fixture.invalid", GITEA_TOKEN: "fixture", GITEA_OWNER: "owner" };
  const full_name = "owner/tc-app-" + appId;
  let writes = 0;
  const request: any = async (_url: string, opts: any) => {
    if (_url.endsWith("/user")) return Response.json({ is_admin: true });
    if (opts.method === "DELETE") writes++;
    return Response.json({ full_name, id: 42, private: true, permissions: { admin: true }, owner: { login: "owner" } });
  };
  await assert.rejects(
    purgeHostedRepository(
      appId,
      resource.app.org_id,
      env.GITEA_URL + "/" + full_name + ".git",
      AbortSignal.timeout(1000),
      env,
      request,
      false,
      { provider: env.GITEA_URL, id: "41" },
    ),
  );
  assert.equal(writes, 0);
});

test("held historical object retains its slot, foreign owner cannot reach delete", async (t) => {
  const { setAppPlatformForTests } = await import("../../src/lib/app-platform/index.js");
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    setAppPlatformForTests(null);
  });
  Object.assign(process.env, {
    ALIYUN_ACCOUNT_ID: "123",
    APPS_REGION: "cn-hangzhou",
    APPS_OSS_BUCKET: "archive",
  });
  const subpath = "env-files/" + environmentId + "/";
  const storage = {
    purpose: "storage",
    manager: "platform",
    external_id: "archive",
    account_id: "123",
    region: "cn-hangzhou",
    is_exclusive: true,
    infra_profile: null,
    subpath,
    generation: "1",
    resource_locator: "oss:archive",
  };
  let writes = 0,
    foreign = true;
  const calls: string[] = [];
  setAppPlatformForTests(() => ({
    platform: {
      region: "cn-hangzhou",
      bucket: "archive",
      inventory: () => ({
        verifyBucket: async () => {
          if (foreign) throw Error("owner mismatch");
          return [];
        },
      }),
      objectStore: {
        client: {
          async send(c: any) {
            if (c.constructor.name === "DeleteObjectCommand") {
              writes++;
              throw Object.assign(Error("denied"), { code: "WORMProtected" });
            }
            if (c.constructor.name === "ListMultipartUploadsCommand") return { IsTruncated: false };
            return {
              IsTruncated: false,
              Versions: [{ Key: subpath + "test", VersionId: "historical", IsLatest: false }],
            };
          },
        },
      },
    } as any,
  }));
  const db = appsSupabase({ sharedState: { app_lifecycle_operations: [] } });
  db.rpc = async (name: string, args: any) => {
    if (name === "environment_maintenance") return { data: args.p_action === "purge" ? [appId] : [] };
    if (name !== "environment_purge") return { data: [], error: null };
    calls.push(args.p_action);
    return {
      data: args.p_action === "claim" ? { ...job, targets: [{ ...resource, bindings: [storage] }] } : true,
      error: null,
    };
  };
  const tick = () => runAppUndeployTick({ store: makeUndeployStore(db), deps: {} });
  assert.equal((await tick()).processed, 0);
  assert.equal(writes, 0);
  foreign = false;
  await tick();
  assert.equal(writes, 1);
  assert.equal(calls.at(-1), "retained");
  assert.ok(!calls.includes("finish"));
});

test("404 cannot confirm deletion without provider, admin and original numeric repository absence", async () => {
  const { purgeHostedRepository } = await import("../../src/lib/forge/inventory.js");
  const env = { GITEA_URL: "https://git.fixture.invalid", GITEA_TOKEN: "fixture", GITEA_OWNER: "owner" };
  const remote = env.GITEA_URL + "/owner/tc-app-" + appId + ".git";
  let privileged = false,
    oldExists = true;
  const request: any = async (url: string, opts: any) => {
    assert.equal(opts.method, "GET");
    if (url.endsWith("/user")) return Response.json({ is_admin: privileged });
    if (url.endsWith("/repositories/41") && oldExists) return Response.json({ id: 41 });
    return new Response(null, { status: 404 });
  };
  const run = (provider: string) =>
    purgeHostedRepository(appId, resource.app.org_id, remote, AbortSignal.timeout(1000), env, request, false, {
      provider,
      id: "41",
    });
  await assert.rejects(run(env.GITEA_URL));
  privileged = true;
  await assert.rejects(run(env.GITEA_URL));
  oldExists = false;
  await assert.rejects(run("https://other.invalid"));
  await run(env.GITEA_URL);
});

test("bounded purge yields while preserving the newest delete marker across a split key", async () => {
  const { sweepVersions } = await import("../../src/lib/app-environments/purge.js");
  const prefix = "env-files/" + environmentId + "/",
    Key = prefix + "nested";
  const removed: string[] = [];
  let lists = 0;
  const client = {
    async send(c: any) {
      if (c.constructor.name === "DeleteObjectCommand") {
        removed.push(c.input.VersionId);
        return {};
      }
      if (c.constructor.name !== "ListObjectVersionsCommand") return { IsTruncated: false };
      lists++;
      assert.ok(c.input.MaxKeys > 0 && c.input.MaxKeys <= 100);
      return {
        IsTruncated: true,
        NextKeyMarker: Key,
        NextVersionIdMarker: "older",
        Versions: [{ Key, VersionId: "older", IsLatest: false }],
        DeleteMarkers: [{ Key, VersionId: "latest", IsLatest: true }],
      };
    },
  };
  assert.equal(await sweepVersions(client, "files", prefix, AbortSignal.timeout(1000)), "more");
  assert.deepEqual(removed, ["older"]);
  assert.equal(lists, 1);
});

test("a later heartbeat reaches the third app and records finish failure", async (t) => {
  const { purgeQueue } = await import("../../src/lib/app-environments/purge.js");
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  const ids = [randomUUID(), randomUUID(), appId];
  Object.assign(process.env, {
    ALIYUN_ACCOUNT_ID: "123",
    APPS_REGION: "cn-hangzhou",
    APPS_OSS_BUCKET: "archive",
  });
  let failure = "";
  const queue = purgeQueue({
    rpc: async (_: string, { p_action, p_input, p_after }: any) => {
      if (p_action === "purge") return { data: p_after === ids[1] ? [appId] : ids.slice(0, 2) };
      if (p_action === "claim") return { data: { ...job, appId: p_input.appId } };
      if (p_action === "finish") throw Error("transaction rolled back");
      if (p_action === "failed") failure = p_input.step;
      return { data: true };
    },
  });
  assert.equal((await queue.claimPurge(Date.now() + 5000, 2)).length, 2);
  const jobs = await queue.claimPurge(Date.now() + 5000, 2);
  assert.equal(jobs[0].appId, appId);
  assert.equal(await queue.runPurge(jobs[0], Date.now() + 5000), "retry");
  assert.equal(failure, "finish");
});

test("an inconsistent continuation cannot expose a deleted object's earlier history", async () => {
  const { sweepVersions } = await import("../../src/lib/app-environments/purge.js");
  const prefix = "env-files/" + environmentId + "/";
  let writes = 0;
  const client = {
    async send(c: any) {
      if (c.constructor.name === "DeleteObjectCommand") {
        writes++;
        return {};
      }
      if (c.constructor.name !== "ListObjectVersionsCommand") return { IsTruncated: false };
      return {
        IsTruncated: true,
        NextKeyMarker: prefix + "earlier",
        NextVersionIdMarker: "missing",
        DeleteMarkers: [{ Key: prefix + "later", VersionId: "latest", IsLatest: true }],
      };
    },
  };
  await assert.rejects(sweepVersions(client, "files", prefix, AbortSignal.timeout(1000)));
  assert.equal(writes, 0);
});
