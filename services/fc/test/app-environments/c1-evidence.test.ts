import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createFcEvidenceReader, compareEvidence } from "../../src/lib/app-environments/fc-evidence.js";
import { appConnectionString } from "../../src/lib/provisioning/app-postgres.js";
import { sealV2 } from "../../src/lib/provisioning/environment-secrets.js";
import { readMigrationLedger, type MigrationSession } from "../../src/lib/provisioning/app-migrations.js";

const target = { appId: "app", environmentId: "env", accountId: "account", region: "east",
  functionName: "function", functionId: "id" };
const env = { APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64") };
const secret = "short secret";
function fixture() {
  const row = { app_id: "app", app_environment_id: "env", id: "credential", kind: "cron_signing_key",
    encryption_version: 2, credential_revision: 1, revoked_at: null as string | null,
    ciphertext: sealV2({ appId: "app", appEnvironmentId: "env", kind: "cron_signing_key" }, "credential", secret, env) };
  const password = { ...row, kind: "database_password", id: "pg-id",
    ciphertext: sealV2({ appId: "app", appEnvironmentId: "env", kind: "database_password" }, "pg-id", "password", env) };
  const admin = { from(table: string) {
    let kind: string;
    return { select() { return this; }, eq(field: string, value: string) { if (field === "kind") kind = value; return this; }, maybeSingle() {
      return { data: table === "app_secret_mode" ? { enabled: true } : table === "app_environments" ? { id: "env" } : kind === "database_password" ? password : row };
    } };
  } };
  const desired: Record<string, string> = { TEAMCLU_APP_ID: "app", TEAMCLU_APP_ENVIRONMENT_ID: "env",
    TEAMCLU_CRON_SIGNING_KEY: secret, USER_VALUE: "", NODE_ENV: "production" };
  const actual: Record<string, string> = { ...desired, TEAMCLU_DEPLOY_MARKER: "a".repeat(32) };
  const attempt = { target, attemptId: "attempt", versionId: "42", artifactDigest: "sha256:" + "1".repeat(64),
    configRef: "rev1", checksum: "123", desired, database: null };
  const profile: NodeJS.ProcessEnv = { ...env };
  const body = { functionName: "function", functionId: "id", codeChecksum: "123", environmentVariables: actual };
  const logins: string[] = [];
  const { captureEvidence } = createFcEvidenceReader({ admin, env: profile, readAttempt: async () => attempt,
    readLedger: async (login, schema) => {
      logins.push(login);
      assert.equal(schema, "app_test");
      return { ledgerState: "empty", ledgerDigest: "sha256:" + "a".repeat(64) };
    },
    readVersion: async ref => { assert.equal(ref.versionId, attempt.versionId); return body; } });
  return { capture: () => captureEvidence(target, "attempt"), row, actual, desired, attempt, profile, body, logins };
}

test("fresh qualified readbacks allow another ZIP with the same effective configuration and a new config revision", async () => {
  const f = fixture();
  const saved = await f.capture();
  assert.equal(saved.ledgerState, "no_database");
  assert.equal(saved.secretRefs[0].secretId, "credential");
  assert.ok(!JSON.stringify(saved).includes(secret));
  assert.ok(!JSON.stringify(saved).includes(createHash("sha256").update(secret).digest("hex")));
  f.attempt.artifactDigest = "sha256:" + "2".repeat(64);
  f.attempt.versionId = "43";
  f.attempt.configRef = "rev2";
  f.actual.TEAMCLU_DEPLOY_MARKER = "b".repeat(32);
  assert.deepEqual(compareEvidence(saved, await f.capture()), []);
  assert.ok(compareEvidence(null, saved).length);
  assert.equal(saved.configVerification, "qualified_readback_v1");
  assert.doesNotMatch(JSON.stringify(saved), /ConfigMac|keyVersion|USER_VALUE|NODE_ENV/);
  assert.ok(compareEvidence({ ...saved, configVerification: undefined }, saved).length);
  assert.ok(compareEvidence({ ...saved, database: { schema: "other" } }, saved).length);
  assert.ok(compareEvidence(saved, { ...saved, target: { ...target, functionId: "rebuilt" } }).length);
});

test("pending edits, empty versus absent and previously unknown platform variables block fast rollback", async () => {
  const f = fixture();
  delete f.desired.USER_VALUE;
  await assert.rejects(f.capture(), /fc_config_changed/);
  delete f.actual.USER_VALUE;
  f.desired.USER_VALUE = "";
  await assert.rejects(f.capture(), /fc_config_changed/);
  f.actual.USER_VALUE = "";
  f.actual.TEAMCLU_FUTURE = "x";
  await assert.rejects(f.capture(), /fc_config_changed/);
});

test("equal plaintext after rotation, revocation, mismatched FC identity, missing key and unverified credentials fail closed", async () => {
  const f = fixture();
  const saved = await f.capture();
  f.row.credential_revision++;
  assert.ok(compareEvidence(saved, await f.capture()).length);
  f.row.revoked_at = "now";
  await assert.rejects(f.capture(), /^Error: fc_evidence_unavailable$/);
  f.row.revoked_at = null;
  f.desired.TEAMCLU_CRON_SIGNING_KEY = f.actual.TEAMCLU_CRON_SIGNING_KEY = "postgres://secret";
  await assert.rejects(f.capture(), /^Error: fc_evidence_unavailable$/);
  f.desired.TEAMCLU_CRON_SIGNING_KEY = f.actual.TEAMCLU_CRON_SIGNING_KEY = secret;
  f.body.functionId = "other";
  await assert.rejects(f.capture(), /fc_evidence_unavailable/);
  f.body.functionId = "id";
  delete f.profile.APP_SECRETS_ENCRYPTION_KEY;
  await assert.rejects(f.capture(), /fc_evidence_unavailable/);
});

function ledgerSession(pg: PGlite): MigrationSession {
  return { transaction: fn => pg.transaction(tx => fn({
    query: async (sql, params) => (await tx.query(sql, params)).rows as never,
    script: async sql => { await tx.exec(sql); },
  })) };
}

test("read the actual schema after a partial migration, independent of row order, without creating missing tables", async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const read = () => readMigrationLedger(ledgerSession(pg), "app_test");
  await pg.exec("create schema app_test; create table public._teamclu_migrations(name text, checksum text)");
  assert.equal((await read()).ledgerState, "unreadable");
  await pg.exec("create table app_test._teamclu_migrations(name text, checksum text)");
  const empty = await read();
  assert.equal(empty.ledgerState, "empty");
  await pg.exec("insert into app_test._teamclu_migrations values ('01_a.sql',repeat('a',64))");
  await assert.rejects(pg.exec("select 1/0"));
  const partial = await read();
  assert.equal(partial.ledgerState, "present");
  const base = await fixture().capture();
  const database = { instance: "rds", database: "db", schema: "app_test", role: "app_test" };
  const old = { ...base, database, ...empty, secretRefs: [...base.secretRefs,
    { ...base.secretRefs[0], kind: "database_password", secretId: "pg-id" }] };
  assert.deepEqual(compareEvidence(old, old), []);
  assert.ok(compareEvidence(old, { ...old, ...partial }).length);
  assert.ok(compareEvidence(old, { ...old, database: { ...database, role: "other" } }).length);
  await pg.exec("insert into app_test._teamclu_migrations values ('02_B.sql',repeat('b',64))");
  const both = await read();
  await pg.exec("delete from app_test._teamclu_migrations where name='01_a.sql'; insert into app_test._teamclu_migrations values ('01_a.sql',repeat('a',64))");
  assert.deepEqual(await read(), both);
  await pg.exec("drop table app_test._teamclu_migrations");
  const missing = { ...old, ...await read() };
  assert.ok(compareEvidence(missing, missing).length);
});

test("qualified FC read sends the numeric ID and refuses misplaced or unqualified reads without exposing SDK errors", async () => {
  const { makeFcVersions } = await import("../../src/lib/app-platform/aliyun/versions.js");
  const seen: string[] = [];
  const { readVersion: read } = makeFcVersions({ async getFunctionWithOptions(name: string, request: { qualifier: string }) {
    seen.push(request.qualifier);
    if (request.qualifier !== "42") throw Error("postgres://secret");
    return { body: { functionName: name, functionId: "id", codeChecksum: "123", environmentVariables: {} } };
  } } as never, target);
  await read({ target, versionId: "42" });
  await assert.rejects(read({ target, versionId: "43" }), /^Error: fc_version_unverified$/);
  await assert.rejects(read({ target, versionId: "LATEST" }));
  await assert.rejects(read({ target: { ...target, region: "west" }, versionId: "42" }));
  assert.deepEqual(seen, ["42", "43"]);
});

test("bind the original scoped B2 archive even on redeployment with a different attempt ID", async () => {
  const { releaseEvidenceAttempt } = await import("../../src/lib/app-environments/deployment-release.js");
  const appId = "00000000-0000-4000-a000-000000000001";
  const environmentId = "00000000-0000-4000-a000-000000000002";
  const original = "00000000-0000-4000-a000-000000000003";
  const attemptId = "00000000-0000-4000-a000-000000000004";
  const ref = { target: { ...target, appId, environmentId }, versionId: "42" };
  const hash = "sha256:" + "1".repeat(64);
  const manifest = {
    source: { appId, appEnvironmentId: environmentId, branch: "test", repositoryId: "github:13", bindingRevision: "4",
      commitSha: "a".repeat(40), treeSha: "b".repeat(40) },
    artifact: { kind: "zip" as const, digest: hash, versionId: "sealed", size: 42, crc64: "123",
      locator: `oss://bucket/app-releases/${appId}/${original}/${"0".repeat(64)}/code.zip` },
    buildInputDigest: hash, declarationDigest: hash, migrationDigest: hash, configKeys: [],
  };
  const read = () => releaseEvidenceAttempt(ref, attemptId, { manifest, configRef: null }, {}, null);
  assert.equal(read().artifactDigest, hash);
  assert.equal(read().checksum, "123");
  assert.equal(read().attemptId, attemptId);
  manifest.source.appEnvironmentId = original;
  assert.throws(read);
});

test("reject unknown properties in target, a changed artifact checksum and any internal API configuration", async () => {
  const f = fixture();
  f.body.codeChecksum = "321";
  await assert.rejects(f.capture(), /fc_evidence_unavailable/);
  f.body.codeChecksum = "123";
  f.actual.TEAMCLU_INTERNAL_API_PASSWORD = "not permitted";
  await assert.rejects(f.capture(), /fc_evidence_unavailable/);
  delete f.actual.TEAMCLU_INTERNAL_API_PASSWORD;
  Object.assign(f.attempt.target = { ...target }, { connectionString: "postgres://secret" });
  await assert.rejects(f.capture(), /fc_evidence_unavailable/);
});

test("Data App ledger uses A2 login on the platform host, never a runtime endpoint or admin credentials", async () => {
  const f = fixture();
  Object.assign(f.profile, { APPS_RDS_INSTANCE_ID: "rds", APPS_DB_ADMIN_URL: "postgres://admin:root@admin.test/postgres",
    APPS_DB_APP_URL: "postgres://runtime.test" });
  f.attempt.database = { account: "account", region: "east", database: "db", schema: "app_test", role: "app_test",
    instance: "rds", reader: "reader", profile: null, endpoints: "admin.test:5432/runtime.test:5432" };
  f.desired.DATABASE_URL = f.actual.DATABASE_URL = "postgres://attacker.test";
  await assert.rejects(f.capture(), /^Error: fc_evidence_unavailable$/);
  assert.deepEqual(f.logins, []);
  f.desired.DATABASE_URL = f.actual.DATABASE_URL = appConnectionString("postgres://runtime.test/db", "app_test", "app_test", "password");
  const saved = await f.capture();
  assert.deepEqual(f.logins, [appConnectionString("postgres://admin.test/db", "app_test", "app_test", "password")]);
  assert.doesNotMatch(JSON.stringify(saved), /postgres:|admin.test|runtime.test/);
  assert.deepEqual(compareEvidence(saved, saved), []);
  const incomplete = { ...saved, secretRefs: [saved.secretRefs[0]] };
  assert.ok(compareEvidence(incomplete, incomplete).length);
});

test("legacy evidence only accepts a complete matching pair, independent of current key material", async () => {
  const fresh = await fixture().capture();
  const { configVerification, ...rest } = fresh;
  const legacy = { ...rest, keyVersion: "old", runtimeConfigMac: "a".repeat(64), desiredConfigMac: "a".repeat(64) };
  assert.deepEqual(compareEvidence(legacy, fresh), []);
  for (const invalid of [{ ...legacy, desiredConfigMac: "b".repeat(64) }, { ...legacy, keyVersion: null },
    { ...legacy, configVerification }, { ...rest, configVerification: "unknown" }])
    assert.ok(compareEvidence(invalid, fresh).length);
});

test("FORCE RLS hiding a committed migration from the app owner makes the ledger unreadable", async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    create role app_owner nosuperuser nobypassrls;
    create schema app_test authorization app_owner;
    set role app_owner;
    create table app_test._teamclu_migrations(name text primary key, checksum text not null);
    insert into app_test._teamclu_migrations values ('01_a.sql',repeat('a',64));
  `);
  const read = () => readMigrationLedger(ledgerSession(pg), "app_test");
  const before = await read();
  assert.equal(before.ledgerState, "present");
  await pg.exec(`
    insert into app_test._teamclu_migrations values ('02_b.sql',repeat('b',64));
    alter table app_test._teamclu_migrations enable row level security;
    alter table app_test._teamclu_migrations force row level security;
    create policy hide_new on app_test._teamclu_migrations for select using (name='01_a.sql');
  `);
  const visible = () => pg.query("select name from app_test._teamclu_migrations order by name").then(r => r.rows);
  assert.deepEqual(await visible(), [{ name: "01_a.sql" }]);
  const after = await read();
  assert.deepEqual(after, { ledgerState: "unreadable", ledgerDigest: null });
  assert.deepEqual(await visible(), [{ name: "01_a.sql" }]);
  await pg.exec("reset role");
  assert.deepEqual(await visible(), [{ name: "01_a.sql" }, { name: "02_b.sql" }]);
});
