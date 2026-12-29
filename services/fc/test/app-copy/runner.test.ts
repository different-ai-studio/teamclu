import assert from "node:assert/strict";
import test from "node:test";
import { CopyLeaseLost } from "../../src/lib/app-copy/store.js";
import { ApiError } from "../../src/lib/http-utils.js";
import type { SchemaSnapshot } from "../../src/lib/app-copy/postgres-snapshot.js";
import type { CopyJob } from "../../src/lib/app-copy/contract.js";
import { runAppCopyTick, type CopyRunnerDeps, type CopyRunnerStore } from "../../src/lib/app-copy/runner.js";

function fixture() {
  let job = {
    id: "job", userId: "user", sourceAppId: "source", targetAppId: "target", targetTeamId: "team",
    targetOrgId: "target-org", targetSlug: "target-slug", sourceType: "data_app", status: "queued", stage: "queued",
    leaseToken: "lease", leaseUntil: new Date(Date.now() + 120_000).toISOString(), attempts: 0, resources: {},
  } as CopyJob;
  let schema: SchemaSnapshot | null = null;
  let released = false;
  const calls: string[] = [];
  const store: CopyRunnerStore = {
    async claim() { released = false; job = {...job, status: job.status === "cleanup_pending" ? job.status : "running", attempts: job.attempts + 1}; return job; },
    async authorize() { return true; },
    async source() { return {appId:"source",orgId:"source-org",slug:"source-slug",databaseExpected:false,infraProfile:null,gitRemoteUrl:"ssh://git@git.example/owner/source.git",gitAuthKind:"gitea_deploy_key"}; },
    async checkpoint(_id, _lease, stage, resources, artifact) {
      if (artifact) schema = artifact;
      job = {...job, stage, resources: {...job.resources,...resources}, attempts: 0};
      calls.push(stage);
      return job;
    },
    async snapshot() { return schema; },
    async get() { return job; },
    async publish() { calls.push("publish"); job = {...job,status:"succeeded",stage:"complete"}; return job; },
    async fail(_id,_lease,errorCode) { calls.push("fail"); job = {...job,status:"cleanup_pending",stage:"cleanup",errorCode}; return job; },
    async retry() { released = true; calls.push("retry"); return job; },
    async markCleaned() { calls.push("cleaned"); job = {...job,status:"failed"}; return job; },
  };
  const expected: SchemaSnapshot = { objects: [], migrations: [] };
  const deps: CopyRunnerDeps = {
    store, targetProfile: () => "target-profile", adminUrl: () => "postgres://admin-a/postgres",
    databaseEnv: () => ({ APPS_RDS_INSTANCE_ID: "db-a", APPS_DB_ADMIN_URL: "postgres://admin-a/postgres",
      APPS_REGION: "cn-hangzhou", ALIYUN_ACCOUNT_ID: "123" }),
    git: {
      sourceOwner: () => "source-owner",
      targetOwner: () => "target-owner",
      async pinSource() { calls.push("pin"); return { commitSha:"a".repeat(40), defaultBranch:"main" }; },
      async inspectSource() { calls.push("inspect"); return { treeId:"b".repeat(40), migrations:[] }; },
      async transfer(source,sha,target,tree) {
        assert.equal(source.appId,"source"); assert.equal(target.appId,"target");
        assert.equal(target.owner,"target-owner"); assert.equal(sha,"a".repeat(40)); assert.equal(tree,"b".repeat(40));
        calls.push("transfer"); return { treeId:tree,targetCommitSha:"c".repeat(40),remoteUrl:"ssh://git@git.example/target-owner/target.git" };
      },
      async verifyTarget(target, sha) { assert.equal(target.appId,"target"); assert.equal(sha,"c".repeat(40)); calls.push("git verify"); },
      async cleanup(target) { assert.equal(target.appId,"target"); calls.push("git cleanup"); },
    },
    db: {
      async captureSchemaSnapshot() { calls.push("capture"); return structuredClone(expected); },
      async restoreSchemaSnapshot(_url, target) { assert.equal(target.appId,"target"); calls.push("restore"); },
      async verifySchemaSnapshot() { calls.push("verify"); },
      async cleanupSchemaSnapshot(_url, target) { assert.equal(target.appId,"target"); calls.push("schema cleanup"); },
    },
  };
  return {deps, calls, tick: () => runAppCopyTick(deps, Date.now()+60_000), job: () => job,
    release: () => released};
}

test("copy reuses pinned source and artifact after unknown Git write and database restore results", async () => {
  const f = fixture();
  const transfer = f.deps.git.transfer;
  const restore = f.deps.db.restoreSchemaSnapshot;
  let transferLost = true, restoreLost = true;
  f.deps.git.transfer = async (...args) => {
    const result = await transfer(...args);
    if (transferLost) { transferLost = false; throw new Error("response lost"); }
    return result;
  };
  f.deps.db.restoreSchemaSnapshot = async (...args) => {
    await restore(...args);
    if (restoreLost) { restoreLost = false; throw new Error("response lost"); }
  };
  await f.tick();
  assert.equal(f.job().stage,"snapshot_validated");
  await f.tick();
  assert.equal(f.job().stage,"git_ready");
  await f.tick();
  assert.equal(f.job().status,"succeeded");
  assert.equal(f.calls.filter(x=>x==="pin").length,1);
  assert.equal(f.calls.filter(x=>x==="capture").length,1);
  assert.equal(f.calls.filter(x=>x==="transfer").length,2);
  assert.equal(f.calls.filter(x=>x==="restore").length,2);
});

test("unknown publication result cannot trigger cleanup after publication committed", async () => {
  const f = fixture();
  const publish = f.deps.store.publish;
  f.deps.store.publish = async (...args) => { await publish(...args); throw new Error("response lost"); };
  await f.tick();
  assert.equal(f.job().status,"succeeded");
  assert.ok(!f.calls.includes("git cleanup") && !f.calls.includes("fail"));
});

test("revoked requester stops before reading source and ownership conflict holds cleanup", async () => {
  const f = fixture();
  const transfer = f.deps.git.transfer;
  f.deps.git.transfer = async (...args) => { await transfer(...args); throw new ApiError(409,"app_copy_target_conflict","foreign repo"); };
  await f.tick();
  assert.equal(f.job().status,"cleanup_pending");
  f.deps.store.authorize = async () => false;
  f.deps.git.cleanup = async () => { throw new ApiError(409,"app_copy_target_conflict","foreign repo"); };
  await f.tick();
  assert.equal(f.job().status,"cleanup_pending");
  assert.ok(f.release());
  assert.ok(!f.calls.includes("publish"));
  const revoked = fixture();
  revoked.deps.store.authorize = async () => false;
  await revoked.tick();
  assert.ok(!revoked.calls.includes("pin"));
  assert.equal(revoked.job().errorCode,"app_copy_not_authorized");
});

test("stale worker and failed verification never publish, unknown delete results retain the cleanup stage", async () => {
  const stale = fixture();
  stale.deps.store.checkpoint = async () => { throw new CopyLeaseLost(); };
  await stale.tick();
  assert.ok(!stale.calls.includes("publish") && !stale.calls.includes("fail"));
  const f = fixture();
  f.deps.git.verifyTarget = async () => { throw new ApiError(409,"app_copy_target_conflict","target changed"); };
  await f.tick();
  assert.equal(f.job().status,"cleanup_pending");
  const cleanGit = f.deps.git.cleanup;
  f.deps.git.cleanup = async (...args) => { await cleanGit(...args); throw new Error("delete response lost"); };
  await f.tick();
  assert.equal(f.job().status,"cleanup_pending");
  f.deps.git.cleanup = cleanGit;
  await f.tick();
  assert.equal(f.job().status,"failed");
  assert.ok(!f.calls.includes("publish"));
  assert.equal(f.calls.filter(x=>x==="schema cleanup").length,2);
});

test("database evidence is required and an expected schema cannot be treated as uninitialized", async () => {
  for (const reason of ["missing schema", "missing URL", "old RPC", "evidence changes after pin"]) {
    const f = fixture();
    const source = await f.deps.store.source("source");
    assert.ok(source);
    if (reason === "missing URL") f.deps.adminUrl = () => undefined;
    f.deps.store.source = async () => ({
      ...source,
      databaseExpected: reason === "old RPC" ? undefined as unknown as boolean
        : reason !== "evidence changes after pin" || !f.calls.includes("pin"),
    });
    f.deps.db.captureSchemaSnapshot = async () => null;
    for (let i = 0; i < 5 && !f.calls.includes("publish") && !f.calls.includes("fail"); i++) await f.tick();
    assert.equal(f.job().status, "cleanup_pending", reason);
    assert.ok(!f.calls.includes("transfer") && !f.calls.includes("publish"), reason);
  }
});

test("data app preview freezes only locked filenames absent from the snapshot ledger", async () => {
  for (const initialized of [true, false]) {
    const f = fixture();
    const source = await f.deps.store.source("source");
    assert.ok(source);
    f.deps.store.source = async () => ({ ...source, databaseExpected: initialized });
    f.deps.git.inspectSource = async () => ({ treeId: "b".repeat(40), migrations: [
      { name: "001_init.sql", sql: "select 1" }, { name: "002_more.sql", sql: "select 2" },
    ] });
    f.deps.db.captureSchemaSnapshot = async () => initialized
      ? { objects: [], migrations: [{ name: "001_init.sql", checksum: "d".repeat(64) }] } : null;
    await f.tick();
    assert.equal(f.job().status, "succeeded");
    assert.equal(f.job().resources.schemaProvisioned, initialized);
    assert.deepEqual(f.job().resources.pendingMigrationNames,
      initialized ? ["002_more.sql"] : ["001_init.sql", "002_more.sql"]);
    assert.doesNotMatch(JSON.stringify(f.job().resources), /select /);
  }
});

test("pre-publication database restore, verify and compensation share the admission pin", async () => {
  const f = fixture();
  const environmentId = "badcafe0-2222-3333-4444-555555555555";
  Object.assign(f.job(), { targetNamingMode: "environment_code", targetEnvironmentId: environmentId });
  const targets: any[] = [];
  f.deps.db.restoreSchemaSnapshot = async (_url, target) => { targets.push(target); };
  f.deps.db.verifySchemaSnapshot = async (_url, target) => {
    targets.push(target);
    throw new ApiError(409, "app_copy_schema_changed", "conflict");
  };
  f.deps.db.cleanupSchemaSnapshot = async (_url, target) => { targets.push(target); };
  await f.tick();
  await f.tick();
  assert.equal(targets.length, 3);
  for (const target of targets) {
    assert.equal(target.appId, "target");
    assert.equal(target.resources?.environmentId, environmentId);
    assert.equal(target.resources?.schema, "env_" + environmentId.replaceAll("-", ""));
  }
});

test("Copy blocks instance and endpoint drift on retry, verification and compensation", async () => {
  const f = fixture();
  const env = { APPS_RDS_INSTANCE_ID: "db-a", APPS_DB_ADMIN_URL: "postgres://admin-a/postgres",
    APPS_REGION: "cn-hangzhou", ALIYUN_ACCOUNT_ID: "123" };
  Object.assign(f.job(), { targetNamingMode: "environment_code", targetEnvironmentId: "badcafe0-2222-3333-4444-555555555555" });
  f.deps.databaseEnv = () => env;
  f.deps.adminUrl = () => env.APPS_DB_ADMIN_URL;
  let writes = 0;
  f.deps.db.restoreSchemaSnapshot = async () => { if (++writes === 1) throw Error("ack lost"); };
  await f.tick();
  assert.equal(f.job().stage, "git_ready");
  assert.equal(f.job().resources.targetDatabase?.instance, "db-a");
  env.APPS_RDS_INSTANCE_ID = "db-b";
  await f.tick();
  assert.equal(writes, 1);
  env.APPS_RDS_INSTANCE_ID = "db-a";
  env.APPS_DB_ADMIN_URL = "postgres://admin-b/postgres";
  await f.tick();
  assert.equal(writes, 1);
  env.APPS_DB_ADMIN_URL = "postgres://admin-a/postgres";
  f.deps.db.verifySchemaSnapshot = async () => { throw Error("verify again"); };
  await f.tick();
  assert.equal(f.job().stage, "schema_ready");
  env.APPS_RDS_INSTANCE_ID = "db-b";
  f.deps.db.verifySchemaSnapshot = async () => { f.calls.push("wrong verify"); };
  await f.tick();
  assert.ok(!f.calls.includes("wrong verify"));
  Object.assign(f.job(), { status: "cleanup_pending", stage: "cleanup" });
  await f.tick();
  assert.ok(!f.calls.includes("schema cleanup"));
  env.APPS_RDS_INSTANCE_ID = "db-a";
  await f.tick();
  assert.ok(f.calls.includes("schema cleanup"));
});
