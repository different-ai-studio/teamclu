#!/usr/bin/env node
// Phase 4 Step 3: Transactional import + in-transaction verification into
// Hangzhou Prod RDS. Defaults to --dry-run (BEGIN; ... ROLLBACK;).
//
// Usage:
//   PROD_DATABASE_URL="postgres://..." \
//   node scripts/belayo-to-prod/03-import-and-verify.mjs \
//     --bundle-dir /tmp/belayo-bundle-batch1 \
//     [--dry-run | --apply] [--idempotent]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  fetchTableColumns,
  psqlExec,
  sqlQuoteIdent,
  uuidArrayLiteral,
} from "./lib/psql.mjs";
import { formatLegacySkillsSummaryLines } from "./lib/legacy-skills.mjs";

const CHUNK_SIZE = 250;

const { values } = parseArgs({
  options: {
    "bundle-dir": { type: "string" },
    "dry-run": { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
    idempotent: { type: "boolean", default: false },
  },
});

if (!values["bundle-dir"]) {
  console.error("Usage: node 03-import-and-verify.mjs --bundle-dir <dir> [--dry-run | --apply] [--idempotent]");
  process.exit(2);
}
if (values["dry-run"] && values.apply) {
  console.error("Error: specify either --dry-run or --apply, not both.");
  process.exit(2);
}

const applyMode = Boolean(values.apply);
const prodUrl = process.env.PROD_DATABASE_URL?.trim();
if (!prodUrl) {
  console.error("Error: PROD_DATABASE_URL must be set.");
  process.exit(2);
}

const bundleDir = path.resolve(values["bundle-dir"]);
const manifestPath = path.join(bundleDir, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

console.log(
  `=== Importing Belayo bundle (${manifest.orgCount} orgs) -> Prod [${applyMode ? "APPLY (COMMIT)" : "DRY-RUN (ROLLBACK)"}] ===\n`,
);

// 1. Verify bundle checksums before touching the database
const loadedTables = [];
for (const t of manifest.tables) {
  const fullPath = path.join(bundleDir, t.file);
  const raw = fs.readFileSync(fullPath, "utf8");
  const actualSha = crypto.createHash("sha256").update(raw).digest("hex");
  if (actualSha !== t.sha256) {
    throw new Error(`Checksum mismatch for ${t.file}: expected ${t.sha256}, got ${actualSha}`);
  }
  const rows = raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
  if (rows.length !== t.rows) {
    throw new Error(`Row count mismatch in ${t.file}: manifest=${t.rows}, actual=${rows.length}`);
  }
  loadedTables.push({ ...t, data: rows });
}
console.log(`[1/3] Verified SHA-256 checksums for ${loadedTables.length} table files.`);

// 2. Build single-transaction SQL using column intersection against live Prod schema
const sqlParts = [
  "BEGIN;",
  "SET LOCAL lock_timeout = '10s';",
  "SET LOCAL statement_timeout = '10min';",
  // Disable triggers (e.g. trg_orgs_ensure_system_roles, log_audit_changes)
  // during bulk historical load so migrated role UUIDs are preserved verbatim.
  "SET LOCAL session_replication_role = 'replica';",
];

// Sort so G0 -> G2 -> G3 -> G4 -> G5 -> G6 -> G1 (SSO references orgs + auth.users)
const groupOrder = { G0: 0, G2: 1, G3: 2, G4: 3, G5: 4, G6: 5, G1: 6 };
loadedTables.sort((a, b) => (groupOrder[a.group] ?? 99) - (groupOrder[b.group] ?? 99));

function dollarQuote(str) {
  let tag = "mig";
  while (str.includes(`$${tag}$`)) tag += "x";
  return `$${tag}$${str}$${tag}$`;
}

for (const t of loadedTables) {
  if (t.data.length === 0) continue;
  const prodCols = fetchTableColumns(prodUrl, t.schema, t.table);
  if (prodCols.length === 0) {
    throw new Error(`Target table ${t.schema}.${t.table} does not exist on Prod.`);
  }
  const prodWritable = new Set(
    prodCols.filter((c) => c.is_generated === "NEVER").map((c) => c.column_name),
  );
  const cols = t.columns.filter((c) => prodWritable.has(c));
  if (cols.length === 0) {
    throw new Error(`No overlapping writable columns for ${t.schema}.${t.table}.`);
  }

  const colList = cols.map(sqlQuoteIdent).join(", ");
  const fq = `${sqlQuoteIdent(t.schema)}.${sqlQuoteIdent(t.table)}`;
  const conflictClause = values.idempotent ? " ON CONFLICT DO NOTHING" : "";

  for (let i = 0; i < t.data.length; i += CHUNK_SIZE) {
    const chunk = t.data.slice(i, i + CHUNK_SIZE);
    const jsonLit = dollarQuote(JSON.stringify(chunk));
    sqlParts.push(
      `INSERT INTO ${fq} (${colList}) SELECT ${colList} FROM jsonb_populate_recordset(NULL::${fq}, ${jsonLit}::jsonb)${conflictClause};`,
    );
  }
}

// Re-enable normal trigger behavior for post-import verification
sqlParts.push("SET LOCAL session_replication_role = 'origin';");

// 3. In-transaction verification assertions (any failure aborts before COMMIT)
const orgArr = uuidArrayLiteral(manifest.orgIds);
const expectedOrgs = manifest.orgCount;
const expectedTeams = loadedTables.find((t) => t.schema === "amux" && t.table === "teams")?.rows ?? 0;
const expectedApps = loadedTables.find((t) => t.schema === "amux" && t.table === "apps")?.rows ?? 0;
const expectedBindings = loadedTables.find((t) => t.schema === "amux" && t.table === "sso_org_bindings")?.rows ?? 0;
const expectedIdentities = loadedTables.find((t) => t.schema === "amux" && t.table === "sso_identities")?.rows ?? 0;
const retiredSkillIds = (manifest.legacySkills?.retired ?? []).map((r) => r.skillId).filter(Boolean);
const retiredSkillArr = retiredSkillIds.length > 0 ? uuidArrayLiteral(retiredSkillIds) : null;

const legacySkillsVerifySql = retiredSkillArr
  ? `
  DECLARE
    v_unretired int;
    v_stale_installs int;
  BEGIN
    SELECT count(*) INTO v_unretired
      FROM amux.team_skills
     WHERE id = ANY(${retiredSkillArr}::uuid[])
       AND (status <> 'deprecated' OR coalesce(upstream_subscribed, false) = true);
    IF v_unretired > 0 THEN
      RAISE EXCEPTION '% retired legacy partner skills are still active or marketplace-subscribed', v_unretired;
    END IF;

    SELECT count(*) INTO v_stale_installs
      FROM amux.team_skill_installs
     WHERE skill_id = ANY(${retiredSkillArr}::uuid[]);
    IF v_stale_installs > 0 THEN
      RAISE EXCEPTION '% stale team_skill_installs rows still reference retired legacy partner skills', v_stale_installs;
    END IF;
  END;
`
  : "";

sqlParts.push(`
DO $$
DECLARE
  v_orgs int;
  v_teams int;
  v_apps int;
  v_bad_profile int;
  v_bindings int;
  v_identities int;
  v_orphan_roles int;
BEGIN
  SELECT count(*) INTO v_orgs FROM public.orgs WHERE id = ANY(${orgArr}::uuid[]);
  IF v_orgs <> ${expectedOrgs} THEN
    RAISE EXCEPTION 'Org count mismatch: expected %, got %', ${expectedOrgs}, v_orgs;
  END IF;

  SELECT count(*) INTO v_teams FROM amux.teams WHERE oid = ANY(${orgArr}::uuid[]);
  IF v_teams < ${expectedTeams} THEN
    RAISE EXCEPTION 'Team count mismatch: expected >= %, got %', ${expectedTeams}, v_teams;
  END IF;

  SELECT count(*) INTO v_apps FROM amux.apps WHERE org_id = ANY(${orgArr}::uuid[]);
  IF v_apps < ${expectedApps} THEN
    RAISE EXCEPTION 'App count mismatch: expected >= %, got %', ${expectedApps}, v_apps;
  END IF;

  SELECT count(*) INTO v_bad_profile
    FROM amux.apps
   WHERE org_id = ANY(${orgArr}::uuid[])
     AND infra_profile IS DISTINCT FROM '${manifest.infraProfile}';
  IF v_bad_profile > 0 THEN
    RAISE EXCEPTION '% migrated apps do not carry infra_profile=%', v_bad_profile, '${manifest.infraProfile}';
  END IF;

  SELECT count(*) INTO v_bindings
    FROM amux.sso_org_bindings
   WHERE provider = 'betly' AND org_id = ANY(${orgArr}::uuid[]);
  IF v_bindings < ${expectedBindings} THEN
    RAISE EXCEPTION 'SSO binding count mismatch: expected >= %, got %', ${expectedBindings}, v_bindings;
  END IF;

  SELECT count(*) INTO v_identities
    FROM amux.sso_identities
   WHERE provider = 'betly' AND org_id = ANY(${orgArr}::uuid[]);
  IF v_identities < ${expectedIdentities} THEN
    RAISE EXCEPTION 'SSO identity count mismatch: expected >= %, got %', ${expectedIdentities}, v_identities;
  END IF;

  SELECT count(*) INTO v_orphan_roles
    FROM amux.org_roles_users oru
    LEFT JOIN public.roles r ON r.id = oru.role_id
   WHERE oru.org_id = ANY(${orgArr}::uuid[]) AND r.id IS NULL;
  IF v_orphan_roles > 0 THEN
    RAISE EXCEPTION '% migrated amux.org_roles_users rows reference missing public.roles', v_orphan_roles;
  END IF;
${legacySkillsVerifySql}
END $$;
`);

// Smoke-test Partner Login Handoff RPC on a migrated user (rolled back via SAVEPOINT)
const sampleIdentity = loadedTables.find((t) => t.schema === "amux" && t.table === "sso_identities")?.data?.[0];
if (sampleIdentity) {
  const sampleOrg = loadedTables
    .find((t) => t.schema === "public" && t.table === "orgs")
    ?.data?.find((o) => o.id === sampleIdentity.org_id);
  const orgNameLit = dollarQuote(sampleOrg?.name || "Migrated Org");
  sqlParts.push(`
SAVEPOINT handoff_smoke;
DO $$
DECLARE
  r record;
BEGIN
  SELECT * INTO r
    FROM amux.ensure_handoff_identity(
      'betly',
      '${sampleIdentity.tenant_id}',
      ${orgNameLit},
      '${sampleIdentity.subject}',
      'member',
      'Smoke Check'
    );
  IF r.user_id <> '${sampleIdentity.user_id}'::uuid THEN
    RAISE EXCEPTION 'Handoff smoke failed: expected migrated user %, got %', '${sampleIdentity.user_id}', r.user_id;
  END IF;
  IF r.provisioned_org THEN
    RAISE EXCEPTION 'Handoff smoke failed: migrated org should not report provisioned_org=true';
  END IF;
END $$;
ROLLBACK TO SAVEPOINT handoff_smoke;
`);
}

sqlParts.push(applyMode ? "COMMIT;" : "ROLLBACK;");

console.log(`[2/3] Executing transactional import (${loadedTables.reduce((n, t) => n + t.rows, 0)} total rows)...`);
psqlExec(prodUrl, sqlParts.join("\n"));
console.log(
  `[3/3] ✓ Verification passed (${expectedOrgs} orgs, ${expectedTeams} teams, ${expectedApps} apps, ${expectedIdentities} pre-bound SSO identities).`,
);
if (manifest.legacySkills) {
  for (const line of formatLegacySkillsSummaryLines(manifest.legacySkills)) {
    console.log(`      ${line}`);
  }
}
console.log(
  applyMode
    ? "\n✓ COMMITTED to Prod."
    : "\n✓ DRY-RUN COMPLETE (transaction rolled back cleanly — re-run with --apply when ready).",
);
