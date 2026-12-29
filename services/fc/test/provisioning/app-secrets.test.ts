import { test } from "node:test";
import assert from "node:assert/strict";
import { appsSupabase } from "../fixtures/apps-repository.js";
import {
  getAppSecretSupabase, putAppSecretSupabase, deleteAppSecretSupabase,
  seal,
  open,
  requireAppSecretsEncryptionKey,
  OAUTH_CLIENT_SECRET_KIND,
} from "../../src/lib/provisioning/app-secrets.js";

test("roundtrip encrypt/decrypt oauth_client_secret", () => {
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const ct = seal(OAUTH_CLIENT_SECRET_KIND, "super-secret");
  assert.equal(open(OAUTH_CLIENT_SECRET_KIND, ct), "super-secret");
});

test("seal throws 503 when APP_SECRETS_ENCRYPTION_KEY is missing", () => {
  const prev = process.env.APP_SECRETS_ENCRYPTION_KEY;
  delete process.env.APP_SECRETS_ENCRYPTION_KEY;
  try {
    assert.throws(
      () => seal(OAUTH_CLIENT_SECRET_KIND, "x"),
      (err: any) => err?.code === "app_secrets_unavailable" && /APP_SECRETS_ENCRYPTION_KEY/.test(err.message),
    );
  } finally {
    if (prev === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
    else process.env.APP_SECRETS_ENCRYPTION_KEY = prev;
  }
});

test("requireAppSecretsEncryptionKey rejects non-32-byte keys", () => {
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(16, 1).toString("base64");
  assert.throws(
    () => requireAppSecretsEncryptionKey(),
    (err: any) => err?.code === "app_secrets_unavailable" && /32 bytes/.test(err.message),
  );
});

test("Forge and OAuth use only the null scope and preserve identity on explicit replacement", async () => {
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  for (const kind of [OAUTH_CLIENT_SECRET_KIND, "git_https_credential"]) {
    const legacy = { app_id: "a", kind, ciphertext: seal(kind, "old"), encryption_version: 1,
      credential_revision: 1, revoked_at: null };
    const state = {
      app_secret_mode: [{ singleton: true, enabled: true }],
      app_secrets: [
        { ...legacy, id: "foreign", app_environment_id: "e" },
        { ...legacy, id: "stable", app_environment_id: null },
      ],
    };
    const admin = appsSupabase({ sharedState: state, projectSelects: true });
    assert.equal(await getAppSecretSupabase(admin, "a", kind), "old");
    await putAppSecretSupabase(admin, "a", kind, "changed");
    assert.equal(state.app_secrets[1].id, "stable");
    assert.equal(state.app_secrets[1].encryption_version, 2);
    assert.equal(await getAppSecretSupabase(admin, "a", kind), "changed");
    await deleteAppSecretSupabase(admin, "a", kind);
    assert.deepEqual(state.app_secrets.map(row => row.id), ["foreign"]);
    assert.equal(await getAppSecretSupabase(admin, "a", kind), null);
  }
});

test("cutover app writes allocate V2 IDs, reject revoked replacements and disallow runtime token overwrites", async () => {
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  const state = {
    app_secret_mode: [{ singleton: true, enabled: true }],
    app_secrets: [] as Array<{ id: string; encryption_version: number; revoked_at: string | null }>,
  };
  const admin = appsSupabase({ sharedState: state });
  await putAppSecretSupabase(admin, "a", OAUTH_CLIENT_SECRET_KIND, "first");
  assert.equal(state.app_secrets[0].encryption_version, 2);
  assert.match(state.app_secrets[0].id, /^[0-9a-f-]{36}$/);
  state.app_secrets[0].revoked_at = "now";
  await assert.rejects(putAppSecretSupabase(admin, "a", OAUTH_CLIENT_SECRET_KIND, "second"));
  await assert.rejects(putAppSecretSupabase(admin, "a", "action_token", "forbidden"));
  await assert.rejects(deleteAppSecretSupabase(admin, "a", "action_token"));
  assert.equal(state.app_secrets.length, 1);
});
