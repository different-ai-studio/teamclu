import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import postgres from "postgres";
import { executeWorkbenchSql } from "../../src/lib/provisioning/app-data-sql.js";
import { appSqlWorkbenchConfig, automaticWorkbenchPassword, workbenchPassword } from "../../src/lib/provisioning/app-sql-reader-config.js";
import { provisionAppPostgres, withDatabaseName } from "../../src/lib/provisioning/app-postgres.js";
import { runAppMigrations } from "../../src/lib/provisioning/app-migrations.js";
import { provisionWorkbenchReader } from "../../src/lib/provisioning/app-sql-reader-provision.js";
import { appRoleName, appSchemaName, orgDatabaseName, workbenchReaderRole } from "../../src/lib/provisioning/pg-name.js";

function config() {
  return appSqlWorkbenchConfig({
    APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
    APPS_SQL_WORKBENCH_CONTROL_URL: "postgres://localhost/control",
    APPS_SQL_WORKBENCH_COORDINATION_KEY: "fixture",
    APPS_SQL_WORKBENCH_READER_KEY: randomBytes(32).toString("hex"),
  })!;
}

test("automatic reader credentials are stable, isolated, and never replace manual credentials", () => {
  const settings = config();
  const target = { orgId: randomUUID(), appId: randomUUID() };
  const password = automaticWorkbenchPassword(settings, target);
  assert.match(password!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(automaticWorkbenchPassword(settings, target), password);
  assert.notEqual(automaticWorkbenchPassword(settings, { ...target, appId: randomUUID() }), password);
  assert.notEqual(automaticWorkbenchPassword(settings, { ...target, orgId: randomUUID() }), password);
  settings.passwords[target.appId] = "manual-password";
  assert.equal(automaticWorkbenchPassword(settings, target), undefined);
  assert.equal(workbenchPassword(settings, target), "manual-password");
  const invalidKey = appSqlWorkbenchConfig({
    APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
    APPS_SQL_WORKBENCH_CONTROL_URL: "postgres://localhost/control",
    APPS_SQL_WORKBENCH_COORDINATION_KEY: "fixture",
    APPS_SQL_WORKBENCH_READER_KEY: "invalid",
    APPS_SQL_WORKBENCH_ROLE_PASSWORDS: JSON.stringify(settings.passwords),
  });
  assert.equal(workbenchPassword(invalidKey, target), "manual-password");
  assert.equal(automaticWorkbenchPassword(invalidKey, { ...target, appId: randomUUID() }), undefined);
  settings.passwords[target.appId] = null;
  assert.equal(automaticWorkbenchPassword(settings, target), undefined);
  assert.equal(workbenchPassword(settings, target), undefined);
});

const adminUrl = process.env.TEAMCLU_APP_SQL_TEST_URL;
test("isolated PostgreSQL provisions readers, reconciles new tables and preserves working credentials", { skip: !adminUrl }, async () => {
  const target = { orgId: randomUUID(), appId: randomUUID(), slug: "inventory" };
  const appRole = appRoleName(target.appId);
  const reader = workbenchReaderRole(target.appId);
  const database = orgDatabaseName(target.orgId);
  const schema = appSchemaName(target.slug, target.appId);
  const password = automaticWorkbenchPassword(config(), target)!;
  const admin = postgres(adminUrl!, { onnotice: () => {} });
  const org = postgres(withDatabaseName(adminUrl!, database), { onnotice: () => {} });
  const query = (sql: string) => executeWorkbenchSql(adminUrl!, target, password, {
    mode: "query", operationId: randomUUID(), sql,
  }, new AbortController().signal);
  try {
    await provisionAppPostgres(adminUrl!, { ...target, password: "runtime", workbenchReaderPassword: password });
    assert.equal((await query("select 1")).mode, "query");
    await runAppMigrations(adminUrl!, {
      ...target,
      migrations: [{ name: "0001_items.sql", sql: `
        create table items (id int);
        create table restricted (id int);
        alter table restricted enable row level security;
      ` }],
    });
    await assert.rejects(query("select id from items"), { code: "sql_rejected" });
    await provisionAppPostgres(adminUrl!, { ...target, password: "runtime", workbenchReaderPassword: password });
    await org.begin(tx => provisionWorkbenchReader(tx, target, password));
    assert.equal((await query("select id from items")).mode, "query");
    await assert.rejects(query("select name from _teamclu_migrations"), { code: "sql_rejected" });
    await assert.rejects(query("select id from restricted"), { code: "sql_rejected" });
    const [acl] = await org`
      select has_table_privilege(${reader}, ${schema + ".items"}, 'INSERT') as write,
        has_table_privilege(${reader}, ${schema + "._teamclu_migrations"}, 'SELECT') as internal,
        has_table_privilege(${reader}, ${schema + ".restricted"}, 'SELECT') as restricted`;
    assert.deepEqual({ ...acl }, { write: false, internal: false, restricted: false });
    await assert.rejects(query("select id from other_app.items"), { code: "sql_rejected" });
    await org.unsafe(`alter table "${schema}".items enable row level security`);
    await org.begin(tx => provisionWorkbenchReader(tx, target, password));
    const [reconciled] = await org`select has_table_privilege(${reader}, ${schema + ".items"}, 'SELECT') as readable`;
    assert.equal(reconciled?.readable, false);
  } finally {
    await org.end();
    await admin.unsafe(`drop database if exists "${database}" with (force)`);
    await admin.unsafe(`drop role if exists "${reader}", "${appRole}"`);
    await admin.end();
  }
});

test("the inventory command checks and backfills an existing App without changing its runtime login", { skip: !adminUrl }, async () => {
  const target = { orgId: randomUUID(), appId: randomUUID(), slug: "existing" };
  const database = orgDatabaseName(target.orgId);
  const reader = workbenchReaderRole(target.appId);
  const provisioner = `app_provisioner_${randomUUID().replaceAll("-", "")}`;
  const provisionerPassword = randomBytes(24).toString("base64url");
  const provisionerUrl = new URL(adminUrl!);
  provisionerUrl.username = provisioner;
  provisionerUrl.password = provisionerPassword;
  const admin = postgres(adminUrl!, { onnotice: () => {} });
  const directory = await mkdtemp(join(tmpdir(), "teamclu-reader-backfill-"));
  const inventory = join(directory, "inventory.json");
  const command = fileURLToPath(new URL("../../src/ops/backfill-app-sql-readers.ts", import.meta.url));
  const readerKey = randomBytes(32).toString("hex");
  const invoke = async (mode: string) => (await promisify(execFile)(process.execPath, ["--import", "tsx", command, mode, inventory], {
    env: { ...process.env,
      APPS_DB_ADMIN_URL: provisionerUrl.toString(),
      APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
      APPS_SQL_WORKBENCH_CONTROL_URL: "postgres://localhost/control",
      APPS_SQL_WORKBENCH_COORDINATION_KEY: "fixture",
      APPS_SQL_WORKBENCH_READER_KEY: readerKey,
      APPS_SQL_WORKBENCH_ROLE_PASSWORDS: "{}",
    },
  })).stdout;
  try {
    await admin.unsafe(`create role "${provisioner}" login nosuperuser createdb createrole password '${provisionerPassword}'`);
    await admin.unsafe(`grant set on parameter log_min_messages, log_statement, temp_file_limit to "${provisioner}"`);
    await admin.unsafe(`alter role "${provisioner}" set createrole_self_grant = 'set,inherit'`);
    const app = await provisionAppPostgres(provisionerUrl.toString(), { ...target, password: "existing-runtime-password" });
    const runtime = postgres(app.connectionString, { onnotice: () => {} });
    try {
      await runtime`create table existing_items (id integer)`;
    } finally {
      await runtime.end();
    }
    await writeFile(inventory, JSON.stringify([target]));
    assert.match(await invoke("--check"), /reader role absent/);
    assert.match(await invoke("--apply"), /reader provisioned and verified/);
    assert.match(await invoke("--apply"), /reader provisioned and verified/);
    const environmentId = randomUUID();
    const schema = "env_" + environmentId.replaceAll("-", "");
    await writeFile(inventory, JSON.stringify([{ ...target, resources: {
      ...target, environmentId, database, schema, role: schema,
      reader: "env_sql_" + environmentId.replaceAll("-", ""), functionNamingMode: "environment_code",
    } }]));
    assert.match(await invoke("--check"), /reader role absent/);
    const runtimeAfter = postgres(app.connectionString, { onnotice: () => {} });
    try {
      const [login] = await runtimeAfter`select current_user as name,
        has_table_privilege(${reader}, oid, 'SELECT') as readable
        from pg_class where oid = 'existing_items'::regclass`;
      assert.equal(login?.name, app.role);
      assert.equal(login?.readable, true);
    } finally {
      await runtimeAfter.end();
    }
  } finally {
    await admin.unsafe(`drop database if exists "${database}" with (force)`);
    await admin.unsafe(`drop role if exists "${reader}", "${appRoleName(target.appId)}"`);
    await admin.unsafe(`drop owned by "${provisioner}"`);
    await admin.unsafe(`drop role "${provisioner}"`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
});

test("environment migration, runtime and SQL reader agree without granting other environments", { skip: !adminUrl }, async () => {
  const orgId = randomUUID(), appId = randomUUID(), environmentId = randomUUID();
  const schema = "env_" + environmentId.replaceAll("-", "");
  const reader = "env_sql_" + environmentId.replaceAll("-", "");
  const database = orgDatabaseName(orgId);
  const target = { orgId, appId, slug: "managed", resources: { orgId, appId, environmentId, schema,
    role: schema, reader, database, functionNamingMode: "environment_code" as const } };
  const admin = postgres(adminUrl!, { onnotice: () => {} });
  const org = postgres(withDatabaseName(adminUrl!, database), { onnotice: () => {} });
  const password = automaticWorkbenchPassword(config(), target)!;
  const query = () => executeWorkbenchSql(adminUrl!, target, password, {
    mode: "query", operationId: randomUUID(), sql: "select id from items",
  }, new AbortController().signal);
  try {
    await runAppMigrations(adminUrl!, { ...target, migrations: [{ name: "0001_init.sql", sql: "create table items(id int);" }] });
    const connection = await provisionAppPostgres(adminUrl!, { ...target, password: "fixture", workbenchReaderPassword: password });
    const runtime = postgres(connection.connectionString, { onnotice: () => {} });
    try { await runtime`insert into items(id) values(1)`; } finally { await runtime.end(); }
    assert.equal((await query()).mode, "query");
    await org.unsafe(`create schema env_other; grant usage on schema env_other to ${reader}`);
    await assert.rejects(query());
  } finally {
    await org.end();
    await admin.unsafe(`drop database if exists ${database} with (force)`);
    await admin.unsafe(`drop role if exists ${reader}, ${schema}`);
    await admin.end();
  }
});
