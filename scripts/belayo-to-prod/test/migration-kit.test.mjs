import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildPreseededSsoRows,
  decodeAes256Key,
  openCiphertext,
  reencryptAppEnvVarRow,
  reencryptAppSecretRow,
  sealPlaintext,
} from "../lib/reencrypt.mjs";
import { MIGRATION_TABLES, SKIPPED_AMUX_TABLES, discoverActiveOrgsSql, isSkippedAmuxTable } from "../lib/tables.mjs";
import { formatDiscoveredOrgsFile, resolvePrecheckConfig } from "../lib/precheck-options.mjs";
import { readOrgIdsFile } from "../lib/psql.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

test("AES-256-GCM re-encryption preserves plaintext across keys and matches FC AAD rules", () => {
  const srcB64 = crypto.randomBytes(32).toString("base64");
  const dstB64 = crypto.randomBytes(32).toString("base64");
  const srcKey = decodeAes256Key(srcB64, "SRC");
  const dstKey = decodeAes256Key(dstB64, "DST");

  // 1. amux.app_secrets (AAD = kind)
  const appSecret = {
    app_id: "00000000-0000-4000-8000-000000000001",
    kind: "storage_token",
    ciphertext: sealPlaintext("storage_token", "tok_live_secret_123", srcKey),
  };
  const rotatedSecret = reencryptAppSecretRow(appSecret, srcKey, dstKey);
  assert.notEqual(rotatedSecret.ciphertext, appSecret.ciphertext);
  assert.equal(openCiphertext("storage_token", rotatedSecret.ciphertext, dstKey), "tok_live_secret_123");
  assert.throws(() => openCiphertext("wrong_kind", rotatedSecret.ciphertext, dstKey));

  // 2. amux.app_env_vars (AAD = `env:${key}` for secrets; plain values untouched; empty secret supported)
  const secretEnv = {
    app_id: "00000000-0000-4000-8000-000000000001",
    key: "BETLY_APP_KEY",
    is_secret: true,
    value: null,
    ciphertext: sealPlaintext("env:BETLY_APP_KEY", "bt_secret_value", srcKey),
  };
  const emptySecretEnv = {
    app_id: "00000000-0000-4000-8000-000000000001",
    key: "EMPTY_KEY",
    is_secret: true,
    value: null,
    ciphertext: sealPlaintext("env:EMPTY_KEY", "", srcKey),
  };
  const plainEnv = {
    app_id: "00000000-0000-4000-8000-000000000001",
    key: "PUBLIC_FLAG",
    is_secret: false,
    value: "true",
    ciphertext: null,
  };

  const r1 = reencryptAppEnvVarRow(secretEnv, srcKey, dstKey);
  assert.equal(openCiphertext("env:BETLY_APP_KEY", r1.ciphertext, dstKey), "bt_secret_value");

  const r2 = reencryptAppEnvVarRow(emptySecretEnv, srcKey, dstKey);
  assert.equal(openCiphertext("env:EMPTY_KEY", r2.ciphertext, dstKey), "");

  const r3 = reencryptAppEnvVarRow(plainEnv, srcKey, dstKey);
  assert.deepEqual(r3, plainEnv);

  // 3. Same key is a zero-churn no-op
  const sameKeyOut = reencryptAppSecretRow(appSecret, srcKey, srcKey);
  assert.equal(sameKeyOut.ciphertext, appSecret.ciphertext);
});

test("buildPreseededSsoRows includes human staff (admin_type>=2) and excludes guests, deleted users, and agents", () => {
  const orgA = "11111111-1111-4111-8111-111111111111";
  const uOwner = "22222222-2222-4222-8222-222222222201";
  const uStaff = "22222222-2222-4222-8222-222222222202";
  const uGuest = "22222222-2222-4222-8222-222222222203";
  const uAgent = "22222222-2222-4222-8222-222222222204";
  const uDeleted = "22222222-2222-4222-8222-222222222205";

  const { bindings, identities } = buildPreseededSsoRows({
    orgs: [{ id: orgA, name: "Gym A" }],
    publicUsers: [
      { id: uOwner, auth_user_id: uOwner, org_id: orgA, admin_type: 3, deleted_at: null },
      { id: uStaff, auth_user_id: uStaff, org_id: orgA, admin_type: 2, deleted_at: null },
      { id: uGuest, auth_user_id: uGuest, org_id: orgA, admin_type: 1, deleted_at: null },
      { id: uAgent, auth_user_id: uAgent, org_id: orgA, admin_type: 2, deleted_at: null },
      { id: uDeleted, auth_user_id: uDeleted, org_id: orgA, admin_type: 2, deleted_at: "2026-12-01T00:00:00Z" },
    ],
    agents: [{ actor_id: "33333333-3333-4333-8333-333333333301", user_id: uAgent }],
  });

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].provider, "betly");
  assert.equal(bindings[0].tenant_id, orgA);
  assert.equal(bindings[0].org_id, orgA);

  assert.deepEqual(
    identities.map((i) => i.user_id),
    [uOwner, uStaff],
  );
  assert.equal(identities[0].subject, uOwner);
});

test("table catalog accounts for every amux table created in active migrations", () => {
  const migDir = path.join(REPO_ROOT, "services/supabase/migrations");
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql"));
  const declared = new Set();
  const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?amux\.([a-z0-9_]+)/gi;
  for (const f of files) {
    const sql = fs.readFileSync(path.join(migDir, f), "utf8");
    for (const m of sql.matchAll(re)) declared.add(m[1].toLowerCase());
  }

  const migrated = new Set(MIGRATION_TABLES.filter((t) => t.schema === "amux").map((t) => t.table));
  const missing = [...declared].filter((t) => !migrated.has(t) && !isSkippedAmuxTable(t));
  assert.deepEqual(missing, [], `Unclassified amux tables: ${missing.join(", ")}`);

  const overlap = [...migrated].filter((t) => isSkippedAmuxTable(t));
  assert.deepEqual(overlap, [], `Tables in both MIGRATION_TABLES and SKIPPED_AMUX_TABLES: ${overlap.join(", ")}`);
});

test("05-migrate-local-amuxd.sh copies teams, preserves secrets, retargets backend.toml, and clears old tokens", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "amuxd-mig-test-"));
  try {
    const teamId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const srcState = path.join(tmpHome, ".amuxd-betly", "teams", teamId, "state");
    fs.mkdirSync(srcState, { recursive: true });
    fs.writeFileSync(
      path.join(srcState, "backend.toml"),
      [
        'kind = "cloud_api"',
        'cloud_api_url = "https://teamclaw-api.ucar.cc"',
        'broker_url = "wss://mqtt.service.ucar.cc/mqtt"',
        'refresh_token = "old-belayo-token"',
        'access_token = "old-access-token"',
        'actor_id = "actor-1"',
      ].join("\n") + "\n",
    );
    fs.writeFileSync(path.join(srcState, "secret.key"), "team-e2e-key");
    fs.writeFileSync(path.join(tmpHome, ".amuxd-betly", "mcp.json"), '{"mcpServers":{}}');
    fs.mkdirSync(path.join(tmpHome, ".betly", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, ".betly", "secrets", "keys.json"), '{"k":"v"}');

    const script = path.join(REPO_ROOT, "scripts/belayo-to-prod/05-migrate-local-amuxd.sh");
    execFileSync("bash", [script, "--brand", "betly"], {
      env: { ...process.env, HOME: tmpHome },
      encoding: "utf8",
    });

    const dstState = path.join(tmpHome, ".amuxd", "teams", teamId, "state");
    assert.equal(fs.readFileSync(path.join(dstState, "secret.key"), "utf8"), "team-e2e-key");
    assert.equal(fs.readFileSync(path.join(tmpHome, ".amuxd", "mcp.json"), "utf8"), '{"mcpServers":{}}');
    assert.equal(fs.readFileSync(path.join(tmpHome, ".teamclu", "secrets", "keys.json"), "utf8"), '{"k":"v"}');

    const rewritten = fs.readFileSync(path.join(dstState, "backend.toml"), "utf8");
    assert.ok(rewritten.includes('cloud_api_url = "https://api.teamclu.cn"'));
    assert.ok(rewritten.includes('broker_url = "wss://mqtt.teamclu.cn/mqtt"'));
    assert.ok(rewritten.includes('refresh_token = ""'));
    assert.ok(rewritten.includes('access_token = ""'));
    assert.ok(rewritten.includes('actor_id = "actor-1"'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("resolvePrecheckConfig validates --belayo-only and --discover-orgs combinations", () => {
  const belayoOnly = resolvePrecheckConfig(
    ["--belayo-only", "--discover-orgs", "--write-orgs-file", "/tmp/out.txt"],
    { BELAYO_DATABASE_URL: "postgres://belayo" },
  );
  assert.equal(belayoOnly.belayoOnly, true);
  assert.equal(belayoOnly.discoverOrgs, true);
  assert.equal(belayoOnly.writeOrgsFile, "/tmp/out.txt");
  assert.equal(belayoOnly.prodUrl, null);

  // --write-orgs-file implies --discover-orgs
  const impliedDiscover = resolvePrecheckConfig(
    ["--belayo-only", "--write-orgs-file", "/tmp/out.txt"],
    { BELAYO_DATABASE_URL: "postgres://belayo" },
  );
  assert.equal(impliedDiscover.discoverOrgs, true);

  // Dual-DB mode still requires PROD_DATABASE_URL
  assert.throws(
    () => resolvePrecheckConfig(["--orgs-file", "/tmp/orgs.txt"], { BELAYO_DATABASE_URL: "postgres://belayo" }),
    /PROD_DATABASE_URL/,
  );

  // Cannot combine --orgs-file with --discover-orgs
  assert.throws(
    () =>
      resolvePrecheckConfig(
        ["--orgs-file", "/tmp/orgs.txt", "--discover-orgs", "--belayo-only"],
        { BELAYO_DATABASE_URL: "postgres://belayo" },
      ),
    /Cannot combine/,
  );
});

test("formatDiscoveredOrgsFile round-trips cleanly through readOrgIdsFile", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "belayo-orgs-test-"));
  try {
    const outPath = path.join(tmpDir, "orgs.txt");
    const content = formatDiscoveredOrgsFile([
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Banana #1\nGym",
        teams: 3,
        actors: 12,
        sessions: 240,
        apps: 2,
        staff_users: 8,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "",
        teams: 1,
        actors: 2,
        sessions: 5,
        apps: 0,
        staff_users: 2,
      },
    ]);
    fs.writeFileSync(outPath, content, "utf8");
    assert.deepEqual(readOrgIdsFile(outPath), [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    assert.ok(discoverActiveOrgsSql({ hasApps: true }).includes("amux.apps"));
    assert.ok(!discoverActiveOrgsSql({ hasApps: false }).includes("amux.apps"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
