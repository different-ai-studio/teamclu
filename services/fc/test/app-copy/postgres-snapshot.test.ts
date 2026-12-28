import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { captureSchemaSnapshot, cleanupSchemaSnapshot, restoreSchemaSnapshot, verifySchemaSnapshot } from "../../src/lib/app-copy/postgres-snapshot.js";
import { runAppMigrations } from "../../src/lib/provisioning/app-migrations.js";
import { provisionAppPostgres, withDatabaseName } from "../../src/lib/provisioning/app-postgres.js";
import { appRoleName, appSchemaName, orgDatabaseName, pgNames, checkedPgNames } from "../../src/lib/provisioning/pg-name.js";

const url = process.env.APP_MIGRATIONS_PG_URL;
const pg = { skip: !url && "set APP_MIGRATIONS_PG_URL for real Postgres" };
const migration = { name: "0001_init.sql", sql: `
  create type state as enum ('open', 'done');
  create table parent (id serial primary key);
  create table items (
    id bigint generated always as identity (start with 41) primary key,
    parent_id integer references parent,
    status state not null default 'open',
    count integer constraint positive check (count > 0)
  );
  create index item_status on items(status) where count > 0;
  create view positive_items as select id, status from items where count > 0;
  insert into parent default values;
  insert into items(parent_id, count) values (1, 2);
` };

async function fixture(fn: (x: {
  source: ReturnType<typeof target>;
  copy: ReturnType<typeof target>;
  sql: ReturnType<typeof postgres>;
  job: string;
}) => Promise<void>, separateOrgs = false) {
  function target(orgId = randomUUID()) { return { orgId, appId: randomUUID(), slug: "snapshot_test" }; }
  const source = target();
  const copy = target(separateOrgs ? undefined : source.orgId);
  const admin = postgres(url!, { onnotice: () => {} });
  await runAppMigrations(url!, { ...source, migrations: [migration], gitCommitSha: "abc" });
  const sql = postgres(withDatabaseName(url!, orgDatabaseName(source.orgId)), { onnotice: () => {} });
  try {
    await fn({source, copy, sql, job: randomUUID()});
  } finally {
    await sql.end();
    for (const org of new Set([source.orgId, copy.orgId])) await admin.unsafe(`drop database if exists ${orgDatabaseName(org)}`);
    for (const app of [source, copy]) await admin.unsafe(`drop role if exists ${appRoleName(app.appId)}`);
    await admin.end();
  }
}

test("copies current schema and baseline without business data, then applies only new migrations", pg, () => fixture(async ({source, copy, sql, job}) => {
  const src = appSchemaName(source.slug, source.appId);
  const dst = appSchemaName(copy.slug, copy.appId);
  await sql.unsafe(`alter table ${src}.items add column manual_note text default '${src}.items'`);
  const snap = await captureSchemaSnapshot(url!, source, [migration]);
  assert.ok(snap);
  await restoreSchemaSnapshot(url!, copy, job, snap);
  await restoreSchemaSnapshot(url!, copy, job, snap);
  await verifySchemaSnapshot(url!, copy, job, snap);
  const [{ column_default }] = await sql`select column_default from information_schema.columns
    where table_schema = ${dst} and table_name = 'items' and column_name = 'manual_note'`;
  assert.equal(column_default, `'${src}.items'::text`);
  const [{count: targetCount}] = await sql.unsafe(`select count(*)::int from ${dst}.positive_items`);
  assert.equal(targetCount, 0);
  const [{count: sourceCount}] = await sql.unsafe(`select count(*)::int from ${src}.positive_items`);
  assert.equal(sourceCount, 1);
  assert.equal((await sql`select has_schema_privilege(${appRoleName(copy.appId)}, ${src}, 'USAGE') as allowed`)[0].allowed, false);
  await runAppMigrations(url!, { ...copy, migrations: [migration, {
    name: "0002_next.sql", sql: "insert into parent default values; insert into items(parent_id, count, manual_note) values (1, 5, 'new');",
  }], gitCommitSha: "def" });
  assert.deepEqual([...await sql.unsafe(`select id::int, manual_note from ${dst}.items`)], [{id: 41, manual_note: "new"}]);
  assert.equal((await sql.unsafe(`select count(*)::int from ${src}.items`))[0].count, 1);
}));

test("restores and verifies with a non-superuser provisioner and default role settings", pg, async () => {
  const admin = postgres(url!, { onnotice: () => {} });
  const provisioner = `copy_fixture_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const copy = {orgId:randomUUID(), appId:randomUUID(), slug:"snapshot_test"};
  const database = orgDatabaseName(copy.orgId);
  const targetRole = appRoleName(copy.appId);
  const job = randomUUID();
  const snapshot = {objects:[], migrations:[]};
  const provisionerUrl = new URL(url!);
  provisionerUrl.username = provisioner;
  provisionerUrl.password = password;
  try {
    await admin.unsafe(`create role ${provisioner} login createdb createrole password '${password}'`);
    await restoreSchemaSnapshot(provisionerUrl.href, copy, job, snapshot);
    await verifySchemaSnapshot(provisionerUrl.href, copy, job, snapshot);
    const [membership] = await admin`
      select current_setting('server_version_num')::int >= 160000 as separate_set,
             pg_has_role(${provisioner}, ${targetRole}, 'USAGE') as inherited
    `;
    if (membership.separate_set) assert.equal(membership.inherited, false);
    assert.deepEqual(await captureSchemaSnapshot(provisionerUrl.href, copy, []), snapshot);
    await cleanupSchemaSnapshot(provisionerUrl.href, copy, job);
    const [state] = await admin`select to_regrole(${targetRole}) is null as removed`;
    assert.equal(state.removed, true);
  } finally {
    await admin.unsafe(`drop database if exists ${database}`);
    await admin.unsafe(`drop role if exists ${targetRole}`);
    await admin.unsafe(`drop role if exists ${provisioner}`);
    await admin.end();
  }
});

test("rejects baseline divergence, cross-schema dependencies, and unsupported row policies", pg, () => fixture(async ({source, sql}) => {
  const sch = appSchemaName(source.slug, source.appId);
  await assert.rejects(captureSchemaSnapshot(url!, source, []), /migration/i);
  await assert.rejects(captureSchemaSnapshot(url!, source, [{...migration, sql:"select 1"}]), /migration/i);
  await sql.unsafe(`create table public.outside_table (id integer); create view ${sch}.external_view as select * from public.outside_table`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /dependenc/i);
  await sql.unsafe(`drop view ${sch}.external_view; alter table ${sch}.items enable row level security`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
}));

test("owned cleanup and transactional rollback preserve unrelated resources", pg, () => fixture(async ({source, copy, sql, job}) => {
  const sch = appSchemaName(copy.slug, copy.appId);
  const snap = await captureSchemaSnapshot(url!, source, [migration]);
  assert.ok(snap);
  await assert.rejects(restoreSchemaSnapshot(url!, copy, job, {
    ...snap, migrations: [...snap.migrations, ...snap.migrations],
  }));
  assert.equal((await sql`select to_regnamespace(${sch}) is null as absent`)[0].absent, true);
  assert.equal((await sql`select to_regrole(${appRoleName(copy.appId)}) is null as absent`)[0].absent, true);
  await restoreSchemaSnapshot(url!, copy, job, snap);
  await assert.rejects(cleanupSchemaSnapshot(url!, copy, randomUUID()), /ownership/i);
  await verifySchemaSnapshot(url!, copy, job, snap);
  await cleanupSchemaSnapshot(url!, copy, job);
  await cleanupSchemaSnapshot(url!, copy, job);
  assert.equal((await sql`select to_regnamespace(${sch}) is null as absent`)[0].absent, true);
  assert.equal((await sql`select to_regnamespace(${appSchemaName(source.slug, source.appId)}) is not null as present`)[0].present, true);
}));

test("checks separately placed target and refuses to confuse missing schema with an orphaned role", pg, () => fixture(async ({source, copy, job}) => {
  assert.equal(await captureSchemaSnapshot(url!, copy, []), null);
  const snap = await captureSchemaSnapshot(url!, source, [migration]);
  assert.ok(snap);
  await restoreSchemaSnapshot(url!, copy, job, snap);
  await verifySchemaSnapshot(url!, copy, job, snap);
  const uninitialized = {...copy, appId: randomUUID()};
  await provisionAppPostgres(url!, {...uninitialized, password: "fixture-password"});
  const dst = postgres(withDatabaseName(url!, orgDatabaseName(copy.orgId)));
  try {
    await dst.unsafe(`drop schema ${appSchemaName(uninitialized.slug, uninitialized.appId)}`);
    await assert.rejects(captureSchemaSnapshot(url!, uninitialized, []), /ownership/i);
  } finally {
    await dst.unsafe(`drop role if exists ${appRoleName(uninitialized.appId)}`);
    await dst.end();
  }
}, true));

test("aborts a fenced restore without writing a target after the fence is released", pg, () => fixture(async ({source, copy, sql, job}) => {
  const snapshot = await captureSchemaSnapshot(url!, source, [migration]);
  assert.ok(snapshot);
  const sch = appSchemaName(copy.slug, copy.appId);
  const controller = new AbortController();
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(${0x7c11}::integer, hashtext(${sch}))`;
    const restoring = assert.rejects(restoreSchemaSnapshot(url!, copy, job, snapshot, controller.signal));
    await new Promise(resolve => setTimeout(resolve, 80));
    controller.abort();
    await restoring;
  });
  assert.equal((await sql`select to_regnamespace(${sch}) is null as absent`)[0].absent, true);
}));

test("rejects late-bound catalog references and unverified functions in defaults and views", pg, () => fixture(async ({source, sql}) => {
  const sch = appSchemaName(source.slug, source.appId);
  await sql.unsafe(`alter table ${sch}.items add column dynamic_id bigint default nextval(to_regclass('${sch}.parent_id_seq'))`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
  await sql.unsafe(`alter table ${sch}.items drop column dynamic_id;
    create view ${sch}.late_lookup as select pg_catalog.to_regclass('${sch}.items') as resolved`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
  await sql.unsafe(`drop view ${sch}.late_lookup;
    create view ${sch}.late_lookup as select concat('${sch}', '.items')::regclass as resolved`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
  await sql.unsafe(`drop view ${sch}.late_lookup;
    create view ${sch}.safe_projection as select count(*), max(id) from ${sch}.items`);
  assert.ok(await captureSchemaSnapshot(url!, source, [migration]));
}));

test("rejects clustered indexes and custom replica identity instead of dropping those settings", pg, () => fixture(async ({source, sql}) => {
  const sch = appSchemaName(source.slug, source.appId);
  await sql.unsafe(`alter table ${sch}.items replica identity full`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
  await sql.unsafe(`alter table ${sch}.items replica identity default; alter table ${sch}.items cluster on items_pkey`);
  await assert.rejects(captureSchemaSnapshot(url!, source, [migration]), /unsupported/i);
}));

test("environment Copy restores, retries, reads and cleans only its reserved schema", pg, () => fixture(async ({source, copy, sql, job}) => {
  const environmentId = randomUUID();
  const schema = "env_" + environmentId.replaceAll("-", "");
  const target = { ...copy, resources: {
    ...copy, environmentId, functionNamingMode: "environment_code" as const, schema, role: schema,
    reader: "env_sql_" + environmentId.replaceAll("-", ""), database: orgDatabaseName(copy.orgId),
  } };
  const snapshot = await captureSchemaSnapshot(url!, source, [migration]);
  assert.ok(snapshot);
  await restoreSchemaSnapshot(url!, target, job, snapshot);
  await restoreSchemaSnapshot(url!, target, job, snapshot);
  await verifySchemaSnapshot(url!, target, job, snapshot);
  assert.deepEqual(await captureSchemaSnapshot(url!, target, [migration]), snapshot);
  assert.equal(await captureSchemaSnapshot(url!, copy, [migration]), null);
  await assert.rejects(cleanupSchemaSnapshot(url!, target, randomUUID()), /ownership/i);
  await cleanupSchemaSnapshot(url!, target, job);
  assert.equal(await captureSchemaSnapshot(url!, target, [migration]), null);
  assert.equal((await sql.unsafe(`select count(*)::int from ${appSchemaName(source.slug, source.appId)}.items`))[0].count, 1);
}));

for (const mode of ["legacy", "environment_code", "empty", "ordinary"] as const) {
  test(`non-superuser first deploy and redeploy: ${mode}`, pg, () => fixture(async ({ source, copy, job, sql }) => {
    const admin = postgres(url!, { onnotice: () => {} });
    const provisioner = "deploy_" + randomUUID().replaceAll("-", "");
    const login = new URL(url!);
    login.username = provisioner;
    login.password = randomUUID();
    const environment = (environmentId: string) => ({
      ...copy, resources: { ...copy, environmentId, functionNamingMode: "environment_code" as const, ...pgNames(copy, environmentId) },
    });
    const target = mode === "environment_code" ? environment(randomUUID()) : copy;
    const sibling = environment(randomUUID());
    const { database, schema, role } = checkedPgNames(target);
    const migrations = mode === "empty" ? [] : [migration];
    const leftovers = () => admin`
      select r.rolname from pg_roles r join pg_auth_members m on m.roleid = r.oid
      where m.member = to_regrole(${provisioner}) and r.rolname ~ '^tc_mig_[a-f0-9]{16}$'`;
    try {
      await admin.unsafe(`create role ${provisioner} login createdb createrole password '${login.password}'`);
      if (mode !== "ordinary") {
        const snapshot = mode === "empty" ? { objects: [], migrations: [] }
          : await captureSchemaSnapshot(url!, source, migrations);
        assert.ok(snapshot);
        await restoreSchemaSnapshot(login.href, target, job, snapshot);
        await verifySchemaSnapshot(login.href, target, job, snapshot);
      }
      if (mode === "environment_code") {
        await provisionAppPostgres(login.href, { ...sibling, password: randomUUID() });
        const owner = postgres(withDatabaseName(login.href, database));
        try {
          // Existing non-App objects still need grants, including quoted names.
          await owner.unsafe(`
            create table ${sibling.resources.schema}.private_data (id integer);
            create table ${schema}."Mixed Table" (id serial);
            revoke all on ${schema}."Mixed Table" from ${role};
            revoke all on sequence ${schema}."Mixed Table_id_seq" from ${role};
          `);
        } finally {
          await owner.end();
        }
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await runAppMigrations(login.href, { ...target, migrations });
        assert.equal(result.applied.length, mode === "ordinary" && !attempt ? 1 : 0);
        const conn = await provisionAppPostgres(login.href, { ...target, password: randomUUID() });
        const runtime = postgres(conn.connectionString);
        try {
          if (migrations.length) {
            assert.equal((await runtime`select count(*)::int as n from items`)[0].n, mode === "ordinary" ? 1 : 0);
          }
          assert.equal((await runtime`select count(*)::int as n from _teamclu_migrations`)[0].n, migrations.length);
          if (!attempt) await runtime`create table local_data (id serial primary key)`;
          assert.equal((await runtime`insert into local_data default values returning id`)[0].id, attempt + 1);
          if (mode === "environment_code") {
            await runtime`insert into "Mixed Table" default values`;
            await assert.rejects(runtime.unsafe(`select * from ${sibling.resources.schema}.private_data`), { code: "42501" });
          }
        } finally {
          await runtime.end();
        }
      }
      await assert.rejects(runAppMigrations(login.href, { ...target, migrations: [
        ...migrations, { name: "0002_fail.sql", sql: "select 1/0" },
      ] }), /0002_fail/);
      assert.equal((await leftovers()).length, 0);
      assert.equal((await sql.unsafe(`select count(*)::int as n from ${pgNames(source).schema}.items`))[0].n, 1);
      const [membership] = await admin`select pg_has_role(${provisioner}, ${role}, 'USAGE') as inherited,
        current_setting('server_version_num')::int >= 160000 as separate_set`;
      if (membership.separate_set) assert.equal(membership.inherited, false);
    } finally {
      await admin.unsafe(`drop database if exists ${database}`);
      for (const row of await leftovers()) await admin.unsafe(`drop role ${row.rolname}`);
      if (mode === "environment_code") await admin.unsafe(`drop role if exists ${sibling.resources.role}`);
      await admin.unsafe(`drop role if exists ${role}`);
      await admin.unsafe(`drop role if exists ${provisioner}`);
      await admin.end();
    }
  }, true));
}
