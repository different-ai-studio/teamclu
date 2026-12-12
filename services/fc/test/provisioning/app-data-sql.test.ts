import assert from "node:assert/strict";
import test from "node:test";
import { cancelWorkbenchQuery } from "../../src/lib/provisioning/app-data-sql.js";
import { compileWorkbenchSelect } from "../../src/lib/provisioning/app-data-sql-select.js";

const schema = "app_inventory_123";

test("compiles a single SELECT against qualified ordinary tables and binds string literals", async () => {
  const query = await compileWorkbenchSelect(
    "SELECT i.id, count(l.id) AS total FROM items i LEFT JOIN lines l ON l.item_id = i.id " +
      "WHERE i.name = 'a;b' GROUP BY i.id ORDER BY total DESC LIMIT 10;", schema,
  );
  assert.deepEqual(query.tables, ["items", "lines"]);
  assert.match(query.text, /ONLY "app_inventory_123"\."items" AS "i"/);
  assert.match(query.text, /pg_catalog\."count"/);
  assert.match(query.text, /\$1/);
  assert.doesNotMatch(query.text, /a;b/);
  assert.deepEqual(query.params, ["a;b", "10"]);
});

test("rejects statements and dependencies outside the allowed SELECT grammar", async () => {
  for (const sql of [
    "select * from items; select 2", "delete from items", "select * into result from items",
    "select id from items for update", "select * from other_app.items", "select * from pg_catalog.pg_class",
    "select custom_function(id) from items", "select id::other_app.custom_type from items",
    "select i.tableoid from items i",
  ]) {
    await assert.rejects(compileWorkbenchSelect(sql, schema), { code: "sql_rejected" }, sql);
  }
});

test("handles quoted identifiers, zero-relation select and SQL comments", async () => {
  const quoted = await compileWorkbenchSelect('/* note */ select "has""quote" from "Order Items";', schema);
  assert.deepEqual(quoted.tables, ["Order Items"]);
  assert.match(quoted.text, /"has""quote"/);
  assert.deepEqual((await compileWorkbenchSelect("select 1 -- comment", schema)).params, ["1"]);
});


test("driver cancellation handles a failed transport once", async () => {
  let attempts = 0;
  const query = { canceller: async (target: unknown) => {
    assert.equal(target, query);
    attempts++;
    throw new Error("test transport closed");
  } };
  await cancelWorkbenchQuery(query);
  await cancelWorkbenchQuery(query);
  assert.equal(attempts, 1);
});
