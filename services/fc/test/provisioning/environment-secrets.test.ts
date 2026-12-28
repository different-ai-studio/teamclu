import { test } from "node:test";
import assert from "node:assert/strict";
import { appsSupabase } from "../fixtures/apps-repository.js";
import { open, seal } from "../../src/lib/provisioning/app-secrets.js";
import {
  ensureSecret, initialEnvironmentId, openScoped, readSecret, sealV2, secretModeEnabled,
  type SecretRow,
} from "../../src/lib/provisioning/environment-secrets.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 19).toString("base64");
const scope = { appId: "app", appEnvironmentId: "initial", kind: "storage_token" };

function secret(): SecretRow {
  return {
    id: "s", app_id: "app", app_environment_id: "initial", kind: scope.kind,
    encryption_version: 2, credential_revision: 1, revoked_at: null,
    ciphertext: sealV2(scope, "s", ""),
  };
}

function fixture(rows: SecretRow[] = []) {
  const state = {
    app_secret_mode: [{ singleton: true, enabled: true }],
    app_environment_migrations: [{ app_id: "app", initial_environment_id: "initial" }],
    app_environments: [{ id: "initial", app_id: "app" }, { id: "next", app_id: "app" }],
    app_secrets: rows,
  };
  return { state, admin: appsSupabase({ sharedState: state, projectSelects: true }) };
}

test("V2 authenticates the UTF8 tuple even if the scope and row are swapped together", () => {
  const row = secret();
  assert.equal(open('["teamclu.app_secrets",2,"app","initial","storage_token","s"]', row.ciphertext), "");
  assert.equal(openScoped(scope, row), "");
  for (const patch of [
    { app_id: "other" }, { app_environment_id: "next" }, { kind: "action_token" },
    { id: "other" }, { encryption_version: 1 }, { encryption_version: 3 }, { revoked_at: "now" },
  ]) {
    const changed = { ...row, ...patch };
    assert.throws(() => openScoped(scope, changed));
    assert.throws(() => openScoped({
      appId: changed.app_id, appEnvironmentId: changed.app_environment_id, kind: changed.kind,
    }, changed));
  }
  assert.throws(() => openScoped(scope, { ...row, ciphertext: sealV2(scope, "other", "") }));
});

test("V1 uses only kind, checks ownership and never follows a later default", async () => {
  const row = { ...secret(), encryption_version: 1, ciphertext: seal(scope.kind, "existing") };
  const { admin } = fixture([row]);
  assert.equal(await initialEnvironmentId(admin, "app"), "initial");
  assert.equal(await readSecret(admin, scope), "existing");
  assert.throws(() => openScoped({ ...scope, appId: "other" }, row));
  row.app_environment_id = "next";
  await assert.rejects(readSecret(admin, { ...scope, appEnvironmentId: "next" }));
  await assert.rejects(initialEnvironmentId(admin, "missing"));
});

test("V2 ensure isolates same-kind rows, preserves empty plaintext and rejects foreign environments", async () => {
  const { admin, state } = fixture([secret()]);
  const other = { ...scope, appEnvironmentId: "next" };
  assert.equal(await readSecret(admin, other), null);
  assert.equal(await ensureSecret(admin, other, () => "new"), "new");
  assert.match(state.app_secrets[1].id, /^[0-9a-f-]{36}$/);
  assert.equal(state.app_secrets[1].encryption_version, 2);
  assert.equal(await readSecret(admin, other), "new");
  assert.equal(await ensureSecret(admin, scope, () => assert.fail()), "");
  await assert.rejects(ensureSecret(admin, { ...scope, appEnvironmentId: "foreign" }, () => "wrong"));
  await assert.rejects(readSecret(admin, { ...scope, appEnvironmentId: null }));
});

test("missing mode, read errors, corrupt and revoked records never trigger generation", async () => {
  let generated = 0;
  const generate = () => String(++generated);
  const { state, admin } = fixture([secret()]);
  state.app_secrets[0].revoked_at = "now";
  await assert.rejects(ensureSecret(admin, scope, generate));
  state.app_secrets[0] = { ...secret(), ciphertext: "" };
  await assert.rejects(ensureSecret(admin, scope, generate));
  state.app_secret_mode = [];
  await assert.rejects(secretModeEnabled(admin));
  await assert.rejects(ensureSecret(admin, scope, generate));
  const failed = { from() { throw new Error("offline"); } };
  await assert.rejects(ensureSecret(failed, scope, generate));
  assert.equal(generated, 0);
});

test("only unique conflict rereads the winning row, other failures do not expose SQL details", async () => {
  for (const code of ["23505", "23514"]) {
    const { state, admin } = fixture();
    const from = admin.from;
    admin.from = (table: string) => {
      const query = from(table);
      if (table === "app_secrets") query.insert = () => {
        state.app_secrets.push(secret());
        return { error: { code, details: "sensitive-detail" } };
      };
      return query;
    };
    const pending = ensureSecret(admin, scope, () => "loser");
    if (code === "23505") assert.equal(await pending, "");
    else await assert.rejects(pending, err => !JSON.stringify(err).includes("sensitive-detail"));
  }
});

test("compatibility ensure inserts V1 only for the initial environment and reads it after cutover", async () => {
  const { admin, state } = fixture();
  state.app_secret_mode[0].enabled = false;
  await assert.rejects(ensureSecret(admin, { ...scope, appEnvironmentId: "next" }, () => "wrong"));
  assert.equal(await ensureSecret(admin, scope, () => "first"), "first");
  const row = state.app_secrets[0];
  assert.equal(row.encryption_version, 1);
  assert.equal(open(scope.kind, row.ciphertext), "first");
  state.app_secret_mode[0].enabled = true;
  assert.equal(await ensureSecret(admin, scope, () => assert.fail()), "first");
  assert.equal(state.app_secrets[0].encryption_version, 1);
});

test("a failed lookup or a unique conflict without a winner cannot return a candidate", async () => {
  const { admin } = fixture();
  const from = admin.from;
  let generated = 0;
  let failRead = true;
  admin.from = (table: string) => {
    const query = from(table);
    if (table === "app_secrets") {
      if (failRead) query.maybeSingle = () => ({ data: null, error: { code: "PGRST116" } });
      query.insert = () => ({ error: { code: "23505" } });
    }
    return query;
  };
  await assert.rejects(ensureSecret(admin, scope, () => String(++generated)));
  assert.equal(generated, 0);
  failRead = false;
  await assert.rejects(ensureSecret(admin, scope, () => String(++generated)));
  assert.equal(generated, 1);
});
