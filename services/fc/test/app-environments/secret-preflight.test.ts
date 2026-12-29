import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { seal } from "../../src/lib/provisioning/environment-secrets.js";
import { preflight } from "../../src/lib/app-environments/secret-preflight.js";

function fixture() {
  const appId = randomUUID(), id = randomUUID(), deployment = randomUUID();
  const env = { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive",
    APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
  const name = "e-k7m2q9vx4n8p";
  const app = { id: appId, deployed_revision: "a".repeat(40), slug: "demo", org_id: randomUUID(), infra_profile: null, app_code: "a-k7m2q9vx4n8p",
    fc_status: "live", deployed_type: "static_web", fc_region: env.APPS_REGION, fc_function_name: name,
    function_naming_mode: "environment_code", oss_bucket: null, default_environment_id: id, default_work_environment_id: id,
    multi_environment_enabled_at: null };
  const bindings = ["function", "function_address"].map(purpose => {
    const external_id = purpose === "function" ? "bound" : name;
    return { id: randomUUID(), environment_id: id, generation: 1, purpose, external_id, evidence: { functionName: name },
      subpath: "", account_id: "123", region: env.APPS_REGION, infra_profile: null, is_exclusive: true,
      resource_locator: purpose + ":" + external_id };
  });
  const values: Record<string,string> = { TEAMCLU_APP_ID: appId, TEAMCLU_STORAGE_TOKEN: randomUUID(),
    TEAMCLU_CRON_SIGNING_KEY: randomUUID() };
  const secret = (kind: string, value: string) => ({ id: randomUUID(), app_id: appId, kind, app_environment_id: id,
    ciphertext: seal(kind, value, env), credential_revision: 1, encryption_version: 1, revoked_at: null });
  const rows: Record<string,any[]> = {
    apps: [app], app_environment_bindings: bindings, app_secret_mode: [{ singleton: true, enabled: false }],
    app_environment_creation: [{ singleton: true, enabled: true }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: id, phase: "active" }],
    app_environments: [{ id, app_id: appId, generation: 1, binding_revision: 1, lifecycle: "active", current_deployment_id: deployment }],
    app_secrets: [secret("storage_token",values.TEAMCLU_STORAGE_TOKEN),secret("cron_signing_key",values.TEAMCLU_CRON_SIGNING_KEY)],
    app_env_vars: [{ app_id: appId, key: "NAME", is_secret: true, ciphertext: seal("env:NAME","",env) }],
    app_cron_jobs: [{ id: randomUUID(), app_id: appId, enabled: true }], app_api_callers: [],
    app_environment_deployments: [{ environment_id: id, verified_id: deployment, source_ref: "b".repeat(40), generation: 1, idempotency_key: deployment }],
    app_api_stage_one_deploy_receipts: [],
  };
  const snapshot = { ...app };
  const admin = {
    async rpc(method, args) {
      assert.equal(method, "read_app_environment_resources");
      assert.deepEqual(args, { p_app: appId, p_environment: id });
      return { data: { app: snapshot, environmentId: id, code: name, generation: 1, bindings, currentDeploymentId: rows.app_environment_deployments[0].verified_id }, error: null };
    },
    from(table) {
      let data = rows[table];
      return {
        select(columns) {
          this.keys = columns.split(",");
          return this;
        }, order() { return this; },
        eq(key, value) { data = data.filter(row => row[key] === value); return this; },
        async maybeSingle() {
          return { data: data[0] ? Object.fromEntries(this.keys.map(k => [k.trim(),data[0][k.trim()]])) : null, error: null };
        },
        async range(start) {
          if (!data) throw Error(values.TEAMCLU_STORAGE_TOKEN);
          const page = data.slice(start,start+1).map(row => Object.fromEntries(this.keys.map(k => [k,row[k]])));
          return { data: page, count: data.length, error: null };
        },
      };
    },
  };
  const read = async () => ({ codeChecksum: "123", functionName: name, functionId: "bound", functionArn: "acs:fc:cn-hangzhou:123:functions/" + name,
    environmentVariables: values });
  return { rows, app, snapshot, values, admin, env, read, secret, run: () => preflight(admin, read, env) };
}

test("read-only preflight follows capped pages and reports only aggregate counts and check ID", async () => {
  const f = fixture();
  const before = JSON.stringify(f.rows);
  const result = await f.run();
  assert.match(result.checkId, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, { apps: 1, serving: 1, jobs: 1, secrets: 2, variables: 1, checkId: result.checkId });
  assert.ok(JSON.stringify(f.rows) === before);
  f.rows.app_secrets[0] = f.secret("storage_token",f.values.TEAMCLU_STORAGE_TOKEN);
  assert.notEqual((await f.run()).checkId, result.checkId);
});

test("reject omitted pages, failed reads, stale runtime, revocation, unsigned Cron and cross-App data without details", async () => {
  for (const corrupt of [
    f => delete f.rows.app_secrets,
    f => f.rows.app_secrets.push(f.rows.app_secrets[0]),
    f => f.rows.app_secrets.pop(),
    f => delete f.values.TEAMCLU_CRON_SIGNING_KEY,
    f => f.values.TEAMCLU_STORAGE_TOKEN = randomUUID(),
    f => f.rows.app_secrets[0].revoked_at = new Date().toISOString(),
    f => f.rows.app_secrets[0].app_environment_id = randomUUID(),
    f => f.rows.app_secrets[0].app_id = randomUUID(),
    f => f.rows.app_cron_jobs[0].app_id = randomUUID(),
    f => f.values.TEAMCLU_APP_ID = randomUUID(),
    f => f.rows.app_env_vars[0].ciphertext = randomUUID(),
    f => f.rows.app_environments[0].current_deployment_id = randomUUID(),
    f => f.rows.app_environment_migrations[0].phase = "shadow",
    f => f.rows.app_secrets.push({ ...f.secret("oauth_client_secret",""), app_environment_id: null, ciphertext: randomUUID() }),
    f => f.app.deployed_type = "data_app",
    f => f.app.fc_function_name = "substituted",
    f => f.values.TEAMCLU_INTERNAL_API_USERNAME = "bad",
  ]) {
    const f = fixture();
    corrupt(f);
    await assert.rejects(f.run(), { message: "secret_preflight_failed" });
  }
  const f = fixture();
  await assert.rejects(preflight(f.admin, async () => { throw Error(f.values.TEAMCLU_STORAGE_TOKEN); }, f.env),
    { message: "secret_preflight_failed" });
});

function withCaller(shadow = false) {
  const f = fixture();
  const deployment = f.rows.app_environment_deployments[0];
  const attempt = deployment.verified_id;
  if (shadow) {
    const hex = createHash("sha256").update(Buffer.from(f.app.id.replaceAll("-", ""), "hex")).update(attempt).digest("hex");
    const local = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20,32)].join("-");
    Object.assign(deployment,{ verified_id: local, generation: 0, idempotency_key: "shadow:" + attempt, source_ref: attempt });
    f.rows.app_environments[0].current_deployment_id = local;
  }
  for (const active of [true,false]) {
    const gateway = randomUUID(), id = randomUUID(), password = randomBytes(32).toString("base64url");
    const kind = "app_api_caller:" + gateway + ":" + f.app.id + ":v1";
    const row = f.secret(kind,password);
    f.rows.app_secrets.push(row);
    f.rows.app_api_callers.push({ id, app_id: f.app.id, environment_id: gateway, app_environment_id: row.app_environment_id,
      username: "app-" + id, secret_id: row.id, secret_kind: kind, credential_revision: 1,
      deployed_revision: active ? 1 : null, deployed_app_revision: active ? f.app.deployed_revision : null,
      deployed_attempt_id: active ? attempt : null });
    if (active) {
      f.values.TEAMCLU_DEPLOY_MARKER = "c".repeat(32);
      f.values.TEAMCLU_INTERNAL_API_DEPLOY_REVISION = f.app.deployed_revision;
      f.values.TEAMCLU_INTERNAL_API_BUILD_REVISION = "b".repeat(40);
      f.rows.app_api_stage_one_deploy_receipts.push({
        app_id: f.app.id, app_environment_id: row.app_environment_id, attempt_id: attempt, environment_id: gateway,
        caller_id: id, caller_revision: 1, caller_ciphertext_hash: createHash("sha256").update(row.ciphertext).digest("hex"),
        function_name: f.app.fc_function_name, provider_function_id: "bound", provider_deploy_marker: f.values.TEAMCLU_DEPLOY_MARKER,
        artifact_kind: "fc-zip-checksum", artifact_identity: "123", app_revision: f.app.deployed_revision,
        build_revision: f.values.TEAMCLU_INTERNAL_API_BUILD_REVISION,
      });
      f.values.TEAMCLU_INTERNAL_API_USERNAME = "app-" + id;
      f.values.TEAMCLU_INTERNAL_API_PASSWORD = password;
    }
  }
  return f;
}

test("match the deployed caller by its exact gateway and Secret ID", async () => {
  const f = withCaller();
  assert.equal((await f.run()).secrets,4);
  f.values.TEAMCLU_INTERNAL_API_USERNAME = f.rows.app_api_callers[1].username;
  await assert.rejects(f.run(), { message: "secret_preflight_failed" });
});

for (const shadow of [false,true]) {
  test((shadow ? "shadow" : "native") + " requires the current caller receipt even on a same-version retry", async () => {
    assert.equal((await withCaller(shadow).run()).secrets,4);
    for (const corrupt of [
      f => f.rows.app_api_stage_one_deploy_receipts.pop(),
      f => f.rows.app_api_callers[0].deployed_attempt_id = null,
      f => f.rows.app_api_callers[0].deployed_attempt_id = f.rows.app_api_stage_one_deploy_receipts[0].attempt_id = randomUUID(),
      f => f.rows.app_api_callers[0].deployed_app_revision = "d".repeat(40),
      f => f.rows.app_api_stage_one_deploy_receipts[0].app_revision = "d".repeat(40),
      f => f.rows.app_api_stage_one_deploy_receipts[0].caller_id = f.rows.app_api_callers[1].id,
      f => f.rows.app_api_stage_one_deploy_receipts[0].caller_ciphertext_hash = "1".repeat(64),
      f => f.values.TEAMCLU_INTERNAL_API_DEPLOY_REVISION = "d".repeat(40),
    ]) {
      const f = withCaller(shadow);
      corrupt(f);
      await assert.rejects(f.run(), { message: "secret_preflight_failed" });
    }
  });
}

test("preflight initializes the service client without a global WebSocket", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const prior = process.env;
  t.after(() => {
    process.env = prior;
    if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
  });
  Reflect.deleteProperty(globalThis, "WebSocket");
  process.env = { ...prior, ...fixture().env, SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "fake" };
  let queried = false;
  const { runPreflight } = await import("../../src/lib/app-environments/secret-preflight.js");
  await assert.rejects(runPreflight(async (input, init) => {
    queried = String(input).includes("/rest/v1/app_secret_mode") && new Headers(init?.headers).get("accept-profile") === "amux";
    return new Response("denied", { status: 403 });
  }), { message: "secret_preflight_failed" });
  assert.equal(queried, true);
});

test("preflight checks vacant uninstalled addresses without reading FC credentials", async () => {
  const { rows, app, snapshot, admin, env } = fixture();
  app.fc_status = snapshot.fc_status = "uninstalled";
  rows.app_environments[0].current_deployment_id = rows.app_environment_deployments[0].verified_id = null;
  rows.app_environment_bindings.shift();
  rows.app_cron_jobs = [];
  const read = async () => assert.fail("GetFunction cannot prove group vacancy");
  const result = await preflight(admin, read, env, async (name, region, profile) => {
    assert.deepEqual([name, region, profile], [app.fc_function_name, env.APPS_REGION, null]);
    return false;
  });
  assert.equal(result.serving, 0);
  for (const exists of [async () => true, async () => { throw { statusCode: 403 }; }]) {
    await assert.rejects(preflight(admin, read, env, exists), { message: "secret_preflight_failed" });
  }
});
