import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { appSchemaName, orgDatabaseName } from "../../src/lib/provisioning/pg-name.js";
import { executeWorkbenchSql, workbenchReaderRole } from "../../src/lib/provisioning/app-data-sql.js";
import { withDatabaseName } from "../../src/lib/provisioning/app-postgres.js";

const adminUrl = process.env.TEAMCLU_APP_SQL_TEST_URL;

test("isolated PostgreSQL enforces reader identity, catalog scope, plan mode and output bounds", { skip: !adminUrl }, async () => {
  const target = { appId: randomUUID(), orgId: randomUUID(), slug: "inventory" };
  const database = orgDatabaseName(target.orgId);
  const schema = appSchemaName(target.slug, target.appId);
  const role = workbenchReaderRole(target.appId);
  const password = "isolated-fixture";
  const admin = postgres(adminUrl!, { onnotice: () => {} });
  const tenant = postgres(withDatabaseName(adminUrl!, database), { onnotice: () => {} });
  const input = (sql: string, mode: "query" | "estimate" = "query") => ({ sql, mode, operationId: randomUUID() });
  const run = (sql: string, mode?: "query" | "estimate", signal = new AbortController().signal) =>
    executeWorkbenchSql(adminUrl!, target, password, input(sql, mode), signal);
  try {
    await admin.unsafe(`create database ${database}`);
    await admin.unsafe(`create role ${role} login noinherit connection limit 1 password '${password}'`);
    await admin.unsafe(`alter role ${role} set log_min_messages = warning`);
    await admin.unsafe(`alter role ${role} set log_lock_waits = on`);
    await admin.unsafe(`alter role ${role} set log_min_duration_statement = '1s'`);
    await admin.unsafe(`alter role ${role} set log_min_error_statement = error`);
    await admin.unsafe(`alter role ${role} set temp_file_limit = '64MB'`);

    await tenant.unsafe(`create schema ${schema}; create schema other_app;
      create table ${schema}.items (id int primary key, label text);
      insert into ${schema}.items select n, repeat('x', 5000) from generate_series(1, 1000) n;
      create table ${schema}.documents (picture bytea, body jsonb);
      insert into ${schema}.documents values (decode(repeat('bd', 7000), 'hex'),
        (select jsonb_agg(md5(n::text)) from generate_series(1, 2000) n));
      create table other_app.items (id int);
      grant usage on schema ${schema} to ${role};
      grant select on ${schema}.items, ${schema}.documents to ${role};`);

    await assert.rejects(run("select 1"), { code: "app_sql_unavailable" });
    await admin.unsafe(`alter role ${role} set log_min_messages = panic`);
    const result = await run("select id as same, id+1 as same from items order by id desc");
    assert.equal(result.mode, "query");
    assert.deepEqual(result.columns, ["same", "same"]);
    assert.equal(result.rows.length, 200);
    assert.deepEqual(result.rows[0], ["1000", "1001"]);
    assert.equal(result.truncated, true);

    const large = await run("select id, label from items limit 200");
    assert.equal(large.mode, "query");
    assert.ok(large.rows.length < 200);
    assert.ok(large.rows[0][1]!.length < 5000);
    assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 512 * 1024);
    const documents = await run("select * from documents");
    assert.equal(documents.mode, "query");
    assert.equal(documents.rows[0][0]?.length, 4096);
    assert.ok(documents.rows[0][0]?.startsWith("\\xbd"));
    assert.equal(documents.rows[0][1], "…");
    assert.equal(documents.truncated, true);

    const empty = await run("select id from items where false");
    assert.equal(empty.mode, "query");
    assert.deepEqual(empty.columns, ["id"]);
    assert.deepEqual(empty.rows, []);

    const literals = await run(`select '{"value": 3}'::jsonb, 'true'::bool, 'infinity'::timestamptz`);
    assert.equal(literals.mode, "query");
    assert.deepEqual(literals.rows, [['{"value": 3}', "true", "infinity"]]);

    await assert.rejects(run("select i from items i", "estimate"), { code: "sql_rejected" });
    await assert.rejects(run("select count(i) from items i"), { code: "sql_rejected" });
    const orderedAlias = await run("select id + 1 as shifted from items order by shifted desc limit 1");
    assert.equal(orderedAlias.mode, "query");
    assert.deepEqual(orderedAlias.rows, [["1001"]]);

    const plan = await run("select id from items where id = 1", "estimate");
    assert.equal(plan.mode, "estimate");
    assert.match(JSON.stringify(plan.plan), /Node Type/);
    assert.doesNotMatch(JSON.stringify(plan.plan), /Actual Rows|Execution Time/);
    await assert.rejects(run("select id from other_app.items"), { code: "sql_rejected" });
    await assert.rejects(run(`select id from ${database}.${schema}.items`), { code: "sql_rejected" });

    await tenant.unsafe(`grant usage on schema other_app to ${role}; grant select on other_app.items to ${role}`);
    await assert.rejects(run("select 1"), { code: "app_sql_unavailable" });
    await tenant.unsafe(`revoke usage on schema other_app from ${role}; revoke select on other_app.items from ${role}`);
    await tenant.unsafe(`alter table ${schema}.items enable row level security`);
    await assert.rejects(run("select id from items", "estimate"), { code: "sql_rejected" });
    await tenant.unsafe(`alter table ${schema}.items disable row level security`);
    await tenant.unsafe(`create index on ${schema}.items (lower(label))`);
    await assert.rejects(run("select id from items"), { code: "sql_rejected" });
    await tenant.unsafe(`drop index ${schema}.items_lower_idx`);

    await tenant.begin(async (tx) => {
      await tx.unsafe(`lock table ${schema}.items in access exclusive mode`);
      await assert.rejects(run("select id from items"), { code: "query_timeout" });
    });

    const controller = new AbortController();
    const running = run("select count(*) from items a cross join items b cross join items c", "query", controller.signal);
    try {
      let observed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [active] = await admin`select exists(select 1 from pg_stat_activity where usename = ${role}
          and state = 'active' and query like '%CROSS JOIN%') as running`;
        if (active.running) {
          observed = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(observed, true);
      controller.abort();
      await assert.rejects(running, { code: "query_cancelled" });
      assert.equal((await run("select 1")).mode, "query");
    } finally {
      controller.abort();
      await running.catch(() => {});
    }
  } finally {
    await tenant.end({ timeout: 1 });
    await admin.unsafe(`drop database if exists ${database} with (force)`);
    await admin.unsafe(`drop role if exists ${role}`);
    await admin.end({ timeout: 1 });
  }
});
