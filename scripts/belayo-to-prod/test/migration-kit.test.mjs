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
import {
  DEFAULT_BETLY_LEGACY_SKILL_SLUGS,
  belayoOfficialSkillHashesSql,
  formatLegacySkillsSummaryLines,
  loadLegacySkillHashesFile,
  mergeOfficialHashes,
  parsePartnerSkillSlugs,
  planAndTransformLegacySkills,
} from "../lib/legacy-skills.mjs";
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

test("planAndTransformLegacySkills retires unmodified official Betly skills and preserves customized copies", () => {
  const officialDynamicV1 = "a".repeat(64);
  const officialTicketV1 = "b".repeat(64);
  const customTicketV3 = "c".repeat(64);
  const customCoachV2 = "d".repeat(64);
  const unrelatedHash = "e".repeat(64);
  const nowIso = "2027-01-01T12:00:00.000Z";

  const teamSkills = [
    // 1. Subscribed marketplace legacy skill -> retire
    {
      id: "skill-dq-mkt",
      team_id: "team-1",
      slug: "dynamic-query",
      status: "published",
      origin: "marketplace",
      upstream_slug: "dynamic-query",
      upstream_subscribed: true,
      upstream_detached_at: null,
      superseded_by: null,
      latest_version: 2,
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    // 2. Local copy whose latest content_hash matches an official historical Belayo release -> retire
    {
      id: "skill-dq-local-official",
      team_id: "team-2",
      slug: "dynamic-query",
      status: "published",
      origin: "local",
      upstream_slug: null,
      upstream_subscribed: false,
      upstream_detached_at: null,
      superseded_by: null,
      latest_version: 1,
      updated_at: "2026-12-01T00:00:00.000Z",
    },
    // 3. Detached & customer-edited marketplace copy (unknown hash) -> preserve & warn
    {
      id: "skill-ticket-custom",
      team_id: "team-1",
      slug: "create-ticket",
      status: "published",
      origin: "marketplace",
      upstream_slug: "create-ticket",
      upstream_subscribed: false,
      upstream_detached_at: "2026-12-10T00:00:00.000Z",
      superseded_by: null,
      latest_version: 3,
      updated_at: "2026-12-10T00:00:00.000Z",
    },
    // 4. Customer-authored local skill matching target slug (unknown hash) -> preserve & warn
    {
      id: "skill-coach-custom",
      team_id: "team-3",
      slug: "coach-commission",
      status: "published",
      origin: "local",
      upstream_slug: null,
      upstream_subscribed: false,
      upstream_detached_at: null,
      superseded_by: null,
      latest_version: 2,
      updated_at: "2026-12-12T00:00:00.000Z",
    },
    // 5. Already deprecated legacy skill -> leave deprecated, ensure upstream_subscribed=false
    {
      id: "skill-fb-deprecated",
      team_id: "team-4",
      slug: "feedback-summary",
      status: "deprecated",
      origin: "marketplace",
      upstream_slug: "feedback-summary",
      upstream_subscribed: true,
      upstream_detached_at: null,
      superseded_by: "feedback-summary",
      latest_version: 1,
      updated_at: "2026-11-01T00:00:00.000Z",
    },
    // 6. Unrelated customer skill -> untouched
    {
      id: "skill-banana-report",
      team_id: "team-1",
      slug: "banana-morning-report",
      status: "published",
      origin: "local",
      upstream_slug: null,
      upstream_subscribed: false,
      upstream_detached_at: null,
      superseded_by: null,
      latest_version: 2,
      updated_at: "2026-12-20T00:00:00.000Z",
    },
  ];

  const teamSkillVersions = [
    { skill_id: "skill-dq-mkt", version: 2, content_hash: officialDynamicV1 },
    { skill_id: "skill-dq-local-official", version: 1, content_hash: officialDynamicV1 },
    { skill_id: "skill-ticket-custom", version: 1, content_hash: officialTicketV1 },
    { skill_id: "skill-ticket-custom", version: 3, content_hash: customTicketV3 },
    { skill_id: "skill-coach-custom", version: 2, content_hash: customCoachV2 },
    { skill_id: "skill-banana-report", version: 2, content_hash: unrelatedHash },
  ];

  const teamSkillInstalls = [
    { id: "inst-1", skill_id: "skill-dq-mkt", actor_id: "actor-1" },
    { id: "inst-2", skill_id: "skill-dq-local-official", actor_id: "actor-2" },
    { id: "inst-3", skill_id: "skill-ticket-custom", actor_id: "actor-1" },
    { id: "inst-4", skill_id: "skill-banana-report", actor_id: "actor-1" },
  ];

  const officialHashesBySlug = mergeOfficialHashes([
    { slug: "dynamic-query", content_hash: officialDynamicV1 },
    { slug: "create-ticket", content_hash: officialTicketV1 },
  ]);

  const result = planAndTransformLegacySkills({
    teamSkills,
    teamSkillVersions,
    teamSkillInstalls,
    targetSlugs: DEFAULT_BETLY_LEGACY_SKILL_SLUGS,
    officialHashesBySlug,
    nowIso,
  });

  const byId = new Map(result.teamSkills.map((s) => [s.id, s]));

  // Retired skills
  assert.equal(byId.get("skill-dq-mkt").status, "deprecated");
  assert.equal(byId.get("skill-dq-mkt").superseded_by, "dynamic-query");
  assert.equal(byId.get("skill-dq-mkt").upstream_subscribed, false);
  assert.equal(byId.get("skill-dq-mkt").upstream_detached_at, nowIso);

  assert.equal(byId.get("skill-dq-local-official").status, "deprecated");
  assert.equal(byId.get("skill-dq-local-official").superseded_by, "dynamic-query");

  // Preserved customized skills
  assert.equal(byId.get("skill-ticket-custom").status, "published");
  assert.equal(byId.get("skill-coach-custom").status, "published");

  // Already deprecated skill has upstream_subscribed cleared
  assert.equal(byId.get("skill-fb-deprecated").status, "deprecated");
  assert.equal(byId.get("skill-fb-deprecated").upstream_subscribed, false);

  // Unrelated skill untouched
  assert.equal(byId.get("skill-banana-report").status, "published");

  // Stale installs for retired skills dropped; customized & unrelated installs kept
  assert.deepEqual(
    result.teamSkillInstalls.map((i) => i.id),
    ["inst-3", "inst-4"],
  );
  assert.equal(result.report.removedInstallCount, 2);

  // Report details
  assert.deepEqual(
    result.report.retired.map((r) => [r.skillId, r.reason]),
    [
      ["skill-dq-mkt", "marketplace_subscribed"],
      ["skill-dq-local-official", "official_content_hash"],
    ],
  );
  assert.deepEqual(
    result.report.preservedCustomized.map((r) => r.skillId),
    ["skill-ticket-custom", "skill-coach-custom"],
  );
  assert.deepEqual(
    result.report.alreadyDeprecated.map((r) => r.skillId),
    ["skill-fb-deprecated"],
  );

  const summaryLines = formatLegacySkillsSummaryLines(result.report);
  assert.equal(summaryLines.length, 3);
  assert.ok(summaryLines[0].includes("retired=2"));
  assert.ok(summaryLines[0].includes("preserved_customized=2"));
  assert.ok(summaryLines[1].includes("create-ticket"));
  assert.ok(summaryLines[2].includes("coach-commission"));
});

test("legacy skill CLI helpers validate slugs, load hashes JSON, and build SQL", () => {
  assert.deepEqual(parsePartnerSkillSlugs(undefined), [...DEFAULT_BETLY_LEGACY_SKILL_SLUGS]);
  assert.deepEqual(parsePartnerSkillSlugs(undefined, { disabled: true }), []);
  assert.deepEqual(parsePartnerSkillSlugs("Dynamic-Query, create-ticket , dynamic-query"), [
    "dynamic-query",
    "create-ticket",
  ]);
  assert.throws(() => parsePartnerSkillSlugs("bad slug!"), /Invalid legacy skill slug/);

  const sql = belayoOfficialSkillHashesSql(["dynamic-query", "create-ticket"]);
  assert.ok(sql.includes("amux.marketplace_skill_versions"));
  assert.ok(sql.includes("'dynamic-query'"));
  assert.equal(belayoOfficialSkillHashesSql([]), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-hashes-test-"));
  try {
    const hashA = "1".repeat(64);
    const hashB = "2".repeat(64);
    const file = path.join(tmpDir, "hashes.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ "Dynamic-Query": [hashA.toUpperCase()], "coach-commission": hashB }),
      "utf8",
    );
    const loaded = loadLegacySkillHashesFile(file);
    assert.ok(loaded.get("dynamic-query").has(hashA));
    assert.ok(loaded.get("coach-commission").has(hashB));

    const merged = mergeOfficialHashes([{ slug: "dynamic-query", content_hash: hashB }], loaded);
    assert.equal(merged.get("dynamic-query").size, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
