#!/usr/bin/env node
// Phase 4 Step 1: Read-only precheck for migrating active Belayo orgs to
// Hangzhou Prod. Never mutates either database.
//
// Full dual-DB mode (compares Belayo vs Hangzhou Prod):
//   BELAYO_DATABASE_URL="postgres://..." \
//   PROD_DATABASE_URL="postgres://..." \
//   BELAYO_APP_SECRETS_KEY="<optional base64>" \
//   node scripts/belayo-to-prod/01-precheck.mjs --orgs-file /tmp/orgs.txt [--show-conflicts]
//
// Belayo-only discovery + audit mode (no Prod RDS tunnel required):
//   BELAYO_DATABASE_URL="postgres://..." \
//   BELAYO_APP_SECRETS_KEY="<optional base64>" \
//   node scripts/belayo-to-prod/01-precheck.mjs --belayo-only --discover-orgs --write-orgs-file /tmp/belayo-orgs.txt

import fs from "node:fs";
import path from "node:path";
import {
  MIGRATION_TABLES,
  discoverActiveOrgsSql,
  fqName,
  isSkippedAmuxTable,
  scopeCteSql,
} from "./lib/tables.mjs";
import {
  fetchTableColumns,
  listSchemaBaseTables,
  psqlQueryJson,
  readOrgIdsFile,
  uuidArrayLiteral,
} from "./lib/psql.mjs";
import {
  formatDiscoveredOrgsFile,
  resolvePrecheckConfig,
} from "./lib/precheck-options.mjs";
import {
  belayoOfficialSkillHashesSql,
  formatLegacySkillsSummaryLines,
  loadLegacySkillHashesFile,
  mergeOfficialHashes,
  parsePartnerSkillSlugs,
  planAndTransformLegacySkills,
} from "./lib/legacy-skills.mjs";
import { decodeAes256Key, openCiphertext } from "./lib/reencrypt.mjs";

let config;
try {
  config = resolvePrecheckConfig(process.argv.slice(2), process.env);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(2);
}

const {
  orgsFile,
  discoverOrgs,
  writeOrgsFile,
  belayoOnly,
  showConflicts,
  partnerSkillSlugsRaw,
  legacySkillHashesFile,
  noRetireLegacySkills,
  belayoUrl,
  prodUrl,
  belayoAppSecretsKey,
} = config;

const legacySkillSlugs = parsePartnerSkillSlugs(partnerSkillSlugsRaw, {
  disabled: noRetireLegacySkills,
});
const extraLegacyHashes = legacySkillHashesFile
  ? loadLegacySkillHashesFile(legacySkillHashesFile)
  : null;

const blockers = [];
const warnings = [];

// 1. Inspect Belayo amux.* tables first (needed for both coverage and org discovery)
const belayoAmuxTables = listSchemaBaseTables(belayoUrl, "amux");
const prodAmuxTables = prodUrl ? new Set(listSchemaBaseTables(prodUrl, "amux")) : null;
const migratedAmuxSet = new Set(
  MIGRATION_TABLES.filter((t) => t.schema === "amux").map((t) => t.table),
);

let orgIds;
let discoveredRows = null;
if (discoverOrgs) {
  discoveredRows = psqlQueryJson(
    belayoUrl,
    discoverActiveOrgsSql({ hasApps: belayoAmuxTables.includes("apps") }),
  );
  if (discoveredRows.length === 0) {
    console.error("Error: No active Belayo organizations with amux.teams/amux.apps were found.");
    process.exit(1);
  }
  orgIds = discoveredRows.map((r) => String(r.id).toLowerCase());
  if (writeOrgsFile) {
    fs.mkdirSync(path.dirname(path.resolve(writeOrgsFile)), { recursive: true });
    fs.writeFileSync(writeOrgsFile, formatDiscoveredOrgsFile(discoveredRows), {
      encoding: "utf8",
      mode: 0o600,
    });
  }
} else {
  orgIds = readOrgIdsFile(orgsFile);
}

const orgArr = uuidArrayLiteral(orgIds);
const cte = scopeCteSql(orgArr);

const modeLabel = belayoOnly ? "Belayo-only Read-Only Audit" : "Belayo -> Hangzhou Prod Precheck";
console.log(`=== ${modeLabel} (${orgIds.length} target orgs) ===\n`);

if (discoveredRows) {
  console.log(`[0/7] Discovered ${discoveredRows.length} active Belayo org(s):`);
  for (const r of discoveredRows) {
    console.log(
      `  ${String(r.id).toLowerCase()}  teams=${String(r.teams).padStart(2)}  actors=${String(r.actors).padStart(3)}  sessions=${String(r.sessions).padStart(5)}  apps=${String(r.apps).padStart(2)}  staff=${String(r.staff_users).padStart(3)}  ${r.name || "(unnamed)"}`,
    );
  }
  if (writeOrgsFile) {
    console.log(`  -> Wrote discovered allowlist to ${writeOrgsFile} (mode 0600, keep outside Git).`);
  }
  console.log();
}

const unclassified = belayoAmuxTables.filter(
  (t) => !migratedAmuxSet.has(t) && !isSkippedAmuxTable(t),
);
if (unclassified.length > 0) {
  blockers.push(
    `Unclassified amux tables on Belayo (add to MIGRATION_TABLES or SKIPPED_AMUX_TABLES): ${unclassified.join(", ")}`,
  );
}
console.log(
  `[1/7] amux table coverage: ${belayoAmuxTables.length} tables on Belayo, ${unclassified.length} unclassified.`,
);

// 2. Verify all target orgs exist on Belayo and check per-table counts + schema diff
const foundOrgs = psqlQueryJson(belayoUrl, `SELECT id, name FROM public.orgs WHERE id = ANY(${orgArr}::uuid[])`);
const foundSet = new Set(foundOrgs.map((r) => String(r.id).toLowerCase()));
const missingOrgs = orgIds.filter((id) => !foundSet.has(id));
if (missingOrgs.length > 0) {
  blockers.push(`Target org UUIDs missing on Belayo: ${missingOrgs.length}`);
}

const counts = [];
for (const entry of MIGRATION_TABLES) {
  const bCols = fetchTableColumns(belayoUrl, entry.schema, entry.table);

  if (bCols.length === 0) {
    if (!entry.optional) blockers.push(`Required table missing on Belayo: ${fqName(entry)}`);
    continue;
  }

  if (prodUrl) {
    const pCols = fetchTableColumns(prodUrl, entry.schema, entry.table);
    if (pCols.length === 0) {
      blockers.push(`Target table missing on Prod: ${fqName(entry)} (apply pending migrations first)`);
      continue;
    }

    const bColSet = new Set(bCols.map((c) => c.column_name));
    const missingRequiredOnBelayo = pCols.filter(
      (c) =>
        !bColSet.has(c.column_name) &&
        c.is_nullable === "NO" &&
        c.column_default === null &&
        c.is_generated === "NEVER",
    );
    if (missingRequiredOnBelayo.length > 0) {
      blockers.push(
        `Prod ${fqName(entry)} has NOT NULL columns absent on Belayo: ${missingRequiredOnBelayo.map((c) => c.column_name).join(", ")}`,
      );
    }
  }

  const [{ cnt }] = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT count(*)::int AS cnt FROM ${entry.schema}.${entry.table} t WHERE ${entry.whereSql}`,
  );
  counts.push({ group: entry.group, table: fqName(entry), rows: cnt });
}

console.log(`[2/7] Row inventory across ${counts.length} active tables:`);
for (const c of counts) {
  if (c.rows > 0 || c.group === "G0" || c.group === "G2") {
    console.log(`  [${c.group}] ${c.table.padEnd(38)} ${c.rows}`);
  }
}

// Confirm no guest-only rows slipped into G0
const [{ guestCount }] = psqlQueryJson(
  belayoUrl,
  `${cte} SELECT count(*)::int AS "guestCount" FROM target_public_users WHERE coalesce(admin_type, 1) < 2`,
);
if (guestCount > 0) {
  warnings.push(
    `${guestCount} public.users rows have admin_type < 2 but hold amux.actors (included for FK integrity, NOT added to sso_identities).`,
  );
}

// 3. Verify Prod has Phase 1 migration (`amux.ensure_handoff_identity` + `'betly'` provider)
if (prodUrl) {
  const [{ hasHandoffRpc }] = psqlQueryJson(
    prodUrl,
    `SELECT (to_regprocedure('amux.ensure_handoff_identity(text,text,text,text,text,text,text,text)') IS NOT NULL) AS "hasHandoffRpc"`,
  );
  if (!hasHandoffRpc) {
    blockers.push(
      "Prod is missing amux.ensure_handoff_identity(...) — apply 20261224120000_partner_login_handoff.sql first.",
    );
  }
  const [{ hasInfraProfile }] = psqlQueryJson(
    prodUrl,
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='amux' AND table_name='apps' AND column_name='infra_profile') AS "hasInfraProfile"`,
  );
  if (!hasInfraProfile) {
    blockers.push(
      "Prod is missing amux.apps.infra_profile — apply 20261206100000_app_infra_profile.sql first.",
    );
  }
  console.log(
    `[3/7] Prod readiness: ensure_handoff_identity=${hasHandoffRpc}, apps.infra_profile=${hasInfraProfile}`,
  );
} else {
  console.log("[3/7] Prod readiness: skipped (--belayo-only; re-run with PROD_DATABASE_URL before export).");
}

// 4. Cross-database unique-key collision scans (or Belayo-side key summary in --belayo-only mode)
function checkOverlap(label, belayoRows, prodRows, keyFn) {
  const prodSet = new Set(prodRows.map(keyFn).filter(Boolean));
  const hits = belayoRows.map(keyFn).filter((k) => k && prodSet.has(k));
  if (hits.length > 0) {
    blockers.push(
      `Collision on ${label}: ${hits.length} matching value(s)${showConflicts ? ` -> ${hits.slice(0, 10).join(", ")}` : ""}`,
    );
  }
  return hits.length;
}

const bOrgIds = psqlQueryJson(belayoUrl, `${cte} SELECT id::text AS k FROM target_orgs`);
const bEmails = psqlQueryJson(
  belayoUrl,
  `${cte} SELECT lower(email) AS k FROM auth.users WHERE id IN (SELECT id FROM target_auth_user_ids) AND email IS NOT NULL AND email <> ''`,
);
const bTeamSlugs = psqlQueryJson(
  belayoUrl,
  `${cte} SELECT slug AS k FROM amux.teams WHERE id IN (SELECT id FROM target_teams) AND slug IS NOT NULL`,
);
const bApps = belayoAmuxTables.includes("apps")
  ? psqlQueryJson(
      belayoUrl,
      `${cte} SELECT slug, app_code, lower(custom_domain) AS custom_domain FROM amux.apps WHERE id IN (SELECT id FROM target_apps)`,
    )
  : [];

if (prodUrl) {
  const pOrgIds = psqlQueryJson(prodUrl, `SELECT id::text AS k FROM public.orgs`);
  const cOrg = checkOverlap("public.orgs.id", bOrgIds, pOrgIds, (r) => r.k);

  const pEmails = psqlQueryJson(
    prodUrl,
    `SELECT lower(email) AS k FROM auth.users WHERE email IS NOT NULL AND email <> ''`,
  );
  const cEmail = checkOverlap("auth.users.email", bEmails, pEmails, (r) => r.k);

  const pTeamSlugs = psqlQueryJson(prodUrl, `SELECT slug AS k FROM amux.teams WHERE slug IS NOT NULL`);
  const cTeamSlug = checkOverlap("amux.teams.slug", bTeamSlugs, pTeamSlugs, (r) => r.k);

  let cAppSlug = 0;
  let cAppCode = 0;
  let cCustomDomain = 0;
  if (prodAmuxTables.has("apps") && belayoAmuxTables.includes("apps")) {
    const pApps = psqlQueryJson(
      prodUrl,
      `SELECT slug, app_code, lower(custom_domain) AS custom_domain FROM amux.apps`,
    );
    cAppSlug = checkOverlap("amux.apps.slug", bApps, pApps, (r) => r.slug);
    cAppCode = checkOverlap("amux.apps.app_code", bApps, pApps, (r) => r.app_code);
    cCustomDomain = checkOverlap("amux.apps.custom_domain", bApps, pApps, (r) => r.custom_domain);
  }
  console.log(
    `[4/7] Collisions: orgs=${cOrg}, auth.email=${cEmail}, teams.slug=${cTeamSlug}, apps.slug=${cAppSlug}, apps.app_code=${cAppCode}, custom_domain=${cCustomDomain}`,
  );
} else {
  const customDomains = bApps.filter((a) => Boolean(a.custom_domain)).length;
  console.log(
    `[4/7] Belayo key inventory (--belayo-only, Prod collision scan skipped): orgs=${bOrgIds.length}, auth.emails=${bEmails.length}, teams.slug=${bTeamSlugs.length}, apps=${bApps.length}, custom_domains=${customDomains}`,
  );
}

// 5. Encryption key smoke check on app_secrets & secret app_env_vars
let secretSampleStatus = "skipped (BELAYO_APP_SECRETS_KEY not provided)";
const secretCounts = { appSecrets: 0, secretEnvVars: 0 };
if (belayoAmuxTables.includes("app_secrets")) {
  const rows = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT kind, ciphertext FROM amux.app_secrets WHERE app_id IN (SELECT id FROM target_apps)`,
  );
  secretCounts.appSecrets = rows.length;
  if (belayoAppSecretsKey && rows.length > 0) {
    const key = decodeAes256Key(belayoAppSecretsKey, "BELAYO_APP_SECRETS_KEY");
    let ok = 0;
    for (const r of rows) {
      try {
        openCiphertext(r.kind, r.ciphertext, key);
        ok++;
      } catch (e) {
        blockers.push(`Failed to decrypt amux.app_secrets kind=${r.kind}: ${e.message}`);
      }
    }
    secretSampleStatus = `verified ${ok}/${rows.length} app_secrets`;
  }
}
if (belayoAmuxTables.includes("app_env_vars")) {
  const rows = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT key, ciphertext FROM amux.app_env_vars WHERE app_id IN (SELECT id FROM target_apps) AND is_secret = true`,
  );
  secretCounts.secretEnvVars = rows.length;
  if (belayoAppSecretsKey && rows.length > 0) {
    const key = decodeAes256Key(belayoAppSecretsKey, "BELAYO_APP_SECRETS_KEY");
    let ok = 0;
    for (const r of rows) {
      try {
        openCiphertext(`env:${r.key}`, r.ciphertext, key);
        ok++;
      } catch (e) {
        blockers.push(`Failed to decrypt amux.app_env_vars key=${r.key}: ${e.message}`);
      }
    }
    secretSampleStatus += `, ${ok}/${rows.length} secret env vars`;
  }
}
console.log(
  `[5/7] Encrypted rows: app_secrets=${secretCounts.appSecrets}, app_env_vars(secret)=${secretCounts.secretEnvVars} (${secretSampleStatus})`,
);

// 6. Active lifecycle ops check
let inflightOps = 0;
if (belayoAmuxTables.includes("app_lifecycle_operations")) {
  const [{ cnt }] = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT count(*)::int AS cnt FROM amux.app_lifecycle_operations WHERE app_id IN (SELECT id FROM target_apps) AND status NOT IN ('completed', 'failed', 'cancelled')`,
  );
  inflightOps = cnt;
  if (inflightOps > 0) {
    warnings.push(
      `${inflightOps} in-flight app_lifecycle_operations — wait for them to finish before cutover.`,
    );
  }
}
console.log(`[6/7] In-flight app lifecycle operations: ${inflightOps}`);

// 7. Partner legacy skill overlap inspection (auto-retire vs customized preserve)
if (
  legacySkillSlugs.length > 0 &&
  belayoAmuxTables.includes("team_skills") &&
  belayoAmuxTables.includes("team_skill_versions")
) {
  const skillRows = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT id, team_id, slug, status, origin, upstream_slug, upstream_subscribed, latest_version FROM amux.team_skills WHERE id IN (SELECT id FROM target_skills)`,
  );
  const versionRows = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT skill_id, version, content_hash FROM amux.team_skill_versions WHERE skill_id IN (SELECT id FROM target_skills)`,
  );
  const installRows = belayoAmuxTables.includes("team_skill_installs")
    ? psqlQueryJson(
        belayoUrl,
        `${cte} SELECT id, skill_id FROM amux.team_skill_installs WHERE skill_id IN (SELECT id FROM target_skills)`,
      )
    : [];
  const marketHashSql =
    belayoAmuxTables.includes("marketplace_skills") &&
    belayoAmuxTables.includes("marketplace_skill_versions")
      ? belayoOfficialSkillHashesSql(legacySkillSlugs)
      : null;
  const marketHashRows = marketHashSql ? psqlQueryJson(belayoUrl, marketHashSql) : [];
  const officialHashesBySlug = mergeOfficialHashes(marketHashRows, extraLegacyHashes);

  const { report } = planAndTransformLegacySkills({
    teamSkills: skillRows,
    teamSkillVersions: versionRows,
    teamSkillInstalls: installRows,
    targetSlugs: legacySkillSlugs,
    officialHashesBySlug,
  });

  console.log(`[7/7] ${formatLegacySkillsSummaryLines(report)[0]}`);
  for (const item of report.preservedCustomized) {
    const hashShort = item.contentHash ? item.contentHash.slice(0, 12) : "none";
    warnings.push(
      `Customized legacy Betly skill preserved: team=${item.teamId} slug=${item.slug} origin=${item.origin} v${item.latestVersion} hash=${hashShort} (will NOT be auto-retired; review before cutover).`,
    );
  }
} else {
  console.log("[7/7] Partner legacy skill scan: skipped.");
}

console.log("\n=== Summary ===");
if (warnings.length > 0) {
  console.log("Warnings:");
  for (const w of warnings) console.log(`  ⚠ ${w}`);
}
if (blockers.length > 0) {
  console.error("Blockers:");
  for (const b of blockers) console.error(`  ✗ ${b}`);
  process.exit(1);
}
console.log(
  belayoOnly
    ? "✓ Belayo-only precheck passed with 0 blockers (run again with PROD_DATABASE_URL before export)."
    : "✓ Precheck passed with 0 blockers.",
);
