import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { retireAppDatabaseRoles } from "../../src/lib/provisioning/app-database-retirement.js";
import { provisionAppPostgres, withDatabaseName } from "../../src/lib/provisioning/app-postgres.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { pgNames } from "../../src/lib/provisioning/pg-name.js";

const adminUrl = process.env.TEST_APP_ROLE_RETIREMENT_PG_URL;

for (const mode of ["legacy", "environment_code"] as const) {
  test(`retire ${mode} App roles, preserving data and other applications`, { skip: !adminUrl }, async (t) => {
    const target = { orgId: randomUUID(), appId: randomUUID(), slug: "retire" };
    const environmentId = randomUUID();
    const names = pgNames(target, mode === "legacy" ? undefined : environmentId);
    const resources = { ...target, ...names, environmentId, functionNamingMode: mode };
    const other = { ...target, appId: randomUUID(), slug: "other" };
    const admin = postgres(adminUrl!, { onnotice: () => {} });
    const provisioner = "provisioner_" + randomUUID().replaceAll("-", "");
    await admin.unsafe(`create role ${provisioner} login createdb createrole`);
    await admin.unsafe(`alter role ${provisioner} set createrole_self_grant = 'set'`);
    const url = new URL(adminUrl!);
    url.username = provisioner;
    const env = { APPS_DB_ADMIN_URL: url.toString() };
    const app = await provisionAppPostgres(url.toString(), { ...target, resources, password: "fixture-password" });
    const neighbor = await provisionAppPostgres(url.toString(), { ...other, password: "fixture-password" });
    const db = postgres(withDatabaseName(adminUrl!, names.database), { onnotice: () => {} });
    const runtime = postgres(app.connectionString, { max: 1 });
    const unrelated = postgres(neighbor.connectionString, { max: 1 });
    const readerUrl = new URL(app.connectionString);
    readerUrl.username = names.reader;
    const reader = postgres(readerUrl.toString(), { max: 1 });
    try {
      await runtime`create table items (id bigint generated always as identity, value text)`;
      await runtime`insert into items (value) values ('retained')`;
      await runtime`create table _teamclu_migrations (name text primary key)`;
      await runtime`insert into _teamclu_migrations values ('0001.sql')`;
      await unrelated`create table neighbor (id int)`;
      await db.unsafe(`create role ${names.reader} login`);
      await db.unsafe(`grant ${names.reader} to ${provisioner} with admin option`);
      await db.unsafe(`grant usage on schema ${names.schema} to ${names.reader}`);
      await db.unsafe(`grant select on ${names.schema}.items to ${names.reader}`);
      const [{ pid: runtimePid }] = await runtime`select pg_backend_pid() as pid`;
      const [{ pid: readerPid }] = await reader`select pg_backend_pid() as pid`;
      const [{ pid: otherPid }] = await unrelated`select pg_backend_pid() as pid`;

      const platform = appsSupabase({ seed: { apps: [{
        id: target.appId, org_id: target.orgId, slug: target.slug, name: "Retire",
        app_code: "a-k7m2q9vx4n8p", created_by_actor_id: "actor-app-1", team_id: "team-1",
        type: "data_app", fc_status: "uninstalled", undeploy_operation: { status: "succeeded" },
      }] } });
      const repo = appsRepo(platform);
      const originalUrl = process.env.APPS_DB_ADMIN_URL;
      t.after(() => {
        if (originalUrl === undefined) delete process.env.APPS_DB_ADMIN_URL;
        else process.env.APPS_DB_ADMIN_URL = originalUrl;
      });
      process.env.APPS_DB_ADMIN_URL = env.APPS_DB_ADMIN_URL;
      const remove = () => mode === "legacy"
        ? repo.deleteApp(target.appId)
        : retireAppDatabaseRoles({ ...target, resources }, env);
      // A foreign owned object must survive and block deletion until reconciled.
      await db.unsafe(`create table public.foreign_item (id int)`);
      await db.unsafe(`alter table public.foreign_item owner to ${names.role}`);
      await assert.rejects(remove, { code: "app_database_retirement_conflict" });
      assert.ok((await platform.from("apps").select("id").eq("id", target.appId).maybeSingle()).data);
      await db.unsafe("drop table public.foreign_item");

      await remove();
      if (mode === "legacy") {
        assert.equal((await platform.from("apps").select("id").eq("id", target.appId).maybeSingle()).data, null);
      }
      await retireAppDatabaseRoles({ ...target, resources }, env);
      assert.deepEqual([...(await db`select rolname from pg_roles where rolname in (${names.role}, ${names.reader})`)], []);
      assert.deepEqual([...(await db`select pid from pg_stat_activity where pid in (${runtimePid}, ${readerPid}, ${otherPid})`)], [{ pid: otherPid }]);
      assert.deepEqual([...(await db`select value from ${db(names.schema)}.items`)], [{ value: "retained" }]);
      assert.deepEqual([...(await db`select name from ${db(names.schema)}._teamclu_migrations`)], [{ name: "0001.sql" }]);
      const [archived] = await db`
        select r.rolname, r.rolcanlogin, r.rolcreaterole
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        join pg_roles r on r.oid = c.relowner
        where n.nspname = ${names.schema} and c.relname = 'items'`;
      assert.deepEqual(archived, { rolname: "archive_" + names.role, rolcanlogin: false, rolcreaterole: false });
      await assert.rejects(() => runtime`select 1`);
      await unrelated`insert into neighbor values (1)`;
    } finally {
      await Promise.all([runtime.end(), unrelated.end(), reader.end(), db.end(), admin.end()]);
    }
  });
}
