import assert from "node:assert/strict";
import { test } from "node:test";
import { environmentCode } from "../../src/lib/app-environments/create.js";
import { appManagedOriginHost, resolveAppFunctionName } from "../../src/lib/apps-function-identity.js";
import { appCurrentPublicUrl, appOrigins } from "../../src/lib/apps-public-host.js";
import { appFunctionTargetFromRow } from "../../src/lib/supabase-repo/shared.js";
import { CopyLeaseLost, CopyStore } from "../../src/lib/app-copy/store.js";
import { appsRepo, appsSupabase, fakeGitea } from "../fixtures/apps-repository.js";

const id = "00000000-0000-0000-00a1-000000000006";
const code = "e-0123456789ab";
const appCode = "a-0123456789ab";

test("a1_create validates literal lower-case Crockford identity", () => {
  assert.equal(environmentCode(code), code);
  for (const invalid of [appCode, code.slice(2), code.toUpperCase(), code + "\n", "e-0123456789au", "e-0123456789oi"]) {
    assert.throws(() => environmentCode(invalid), /invalid app function identity/);
  }
});

test("a1_create uses the verified environment for FC and hosts, never guesses from App Code", () => {
  const row = { id, slug: "demo", app_code: appCode, function_naming_mode: "environment_code" };
  const target = appFunctionTargetFromRow({ ...row, environment_code: code });
  const env = { APPS_FC_ROUTE_DOMAIN: "origin.test", APPS_PUBLIC_DOMAIN: "apps.test" };
  assert.equal(resolveAppFunctionName(target), code);
  assert.equal(appManagedOriginHost(target, env), code + ".origin.test");
  const app = { ...target, id, slug: row.slug, usesAppCodeDomain: true };
  assert.equal(appCurrentPublicUrl(app, env), "https://" + code + ".apps.test");
  assert.deepEqual(appOrigins(app, env), ["https://" + code + ".apps.test"]);
  assert.throws(() => resolveAppFunctionName(appFunctionTargetFromRow(row)), /invalid app function identity/);
  assert.throws(() => resolveAppFunctionName({ ...target, fcFunctionName: appCode }), /invalid app function identity/);
});

test("a1_create Local Only ignores caller identity and skips repository provisioning", async () => {
  const db = appsSupabase({ appInsertId: id, appInsertDefaults: { app_code: appCode } });
  const repo = appsRepo(db);
  const created = await repo.createApp({ teamId: "team-1", name: "Local", type: "static_web", localOnly: true,
    function_naming_mode: "environment_code", environment_code: code, app_code: "a-zzzzzzzzzzzz" });
  assert.equal(created.appCode, appCode);
  const { data } = await db.from("apps").select("*").eq("id", id).single();
  assert.equal(data.function_naming_mode, "app_code");
  assert.equal(data.environment_code, undefined);
  assert.equal(data.git_remote_url, null);
  assert.equal(data.provision_status, "ready");
});

test("a1_create provisions once even when post-insert binding reads are unavailable", async () => {
  const db = appsSupabase({ projectSelects: true, appInsertId: id });
  const from = db.from.bind(db);
  let inserts = 0;
  let bindingReads = 0;
  db.from = (table: string) => {
    const query = from(table);
    if (table !== "apps") return query;
    const insert = query.insert.bind(query);
    const select = query.select.bind(query);
    query.insert = (row: object) => {
      inserts++;
      return insert({ ...row, function_naming_mode: "environment_code", app_code: appCode });
    };
    query.select = (columns: string) => {
      if (inserts && columns.includes("default_environment_id")) {
        bindingReads++;
        query.single = async () => ({ data: null, error: new Error("binding read timed out") });
      }
      return select(columns);
    };
    return query;
  };
  const gitea = fakeGitea();
  const repo = appsRepo(db, { gitea });
  const created = await repo.createApp({ teamId: "team-1", name: "Managed", type: "static_web" });
  assert.equal(created.appCode, appCode);
  assert.equal(inserts, 1);
  assert.equal(bindingReads, 0);
  assert.deepEqual(gitea.ops.filter(([op]: string[]) => op === "createAppRepo"), [["createAppRepo", gitea.owner, id]]);
  const { data } = await db.from("apps").select("provision_status").eq("id", id).single();
  assert.equal(data.provision_status, "repo_created");
});

test("a1_create Copy publishes only through the leased transaction, including retries", async () => {
  const token = "00000000-0000-0000-00a1-000000000008";
  let attempts = 0;
  const store = new CopyStore({
    from() { throw new Error("unexpected direct write"); },
    async rpc(name, args) {
      assert.equal(name, "app_copy_worker_publish");
      assert.deepEqual(args, { p_id: id, p_token: token });
      if (++attempts === 1) return { data: null, error: { code: "23505", message: "environment code allocation exhausted" } };
      if (attempts === 2) return { data: { id, status: "succeeded", stage: "complete" }, error: null };
      return { data: null, error: { message: "app_copy_lease_lost" } };
    },
  });
  await assert.rejects(store.publish(id, token), /storage operation failed/);
  assert.equal((await store.publish(id, token)).status, "succeeded");
  await assert.rejects(store.publish(id, token), CopyLeaseLost);
  assert.equal(attempts, 3);
});
