#!/usr/bin/env node
// Phase 4 Step 2: Read-only export + transform from Belayo into a verified
// local bundle directory (never check bundles containing production data into Git).
//
// Usage:
//   BELAYO_DATABASE_URL="postgres://..." \
//   BELAYO_APP_SECRETS_KEY="<base64>" \
//   PROD_APP_SECRETS_KEY="<base64>" \
//   node scripts/belayo-to-prod/02-export-and-transform.mjs \
//     --orgs-file /path/to/orgs.txt \
//     --out-dir /tmp/belayo-bundle-batch1 \
//     [--infra-profile belayo] \
//     [--partner-skill-slugs dynamic-query,feedback-summary,...] \
//     [--legacy-skill-hashes-file /path/to/hashes.json] \
//     [--no-retire-legacy-skills]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MIGRATION_TABLES, fqName, scopeCteSql } from "./lib/tables.mjs";
import {
  fetchTableColumns,
  listSchemaBaseTables,
  psqlQueryJson,
  readOrgIdsFile,
  sqlQuoteIdent,
  uuidArrayLiteral,
} from "./lib/psql.mjs";
import {
  belayoOfficialSkillHashesSql,
  formatLegacySkillsSummaryLines,
  loadLegacySkillHashesFile,
  mergeOfficialHashes,
  parsePartnerSkillSlugs,
  planAndTransformLegacySkills,
} from "./lib/legacy-skills.mjs";
import {
  buildPreseededSsoRows,
  decodeAes256Key,
  reencryptAppEnvVarRow,
  reencryptAppSecretRow,
} from "./lib/reencrypt.mjs";

const { values } = parseArgs({
  options: {
    "orgs-file": { type: "string" },
    "out-dir": { type: "string" },
    "infra-profile": { type: "string", default: "belayo" },
    "partner-skill-slugs": { type: "string" },
    "legacy-skill-hashes-file": { type: "string" },
    "no-retire-legacy-skills": { type: "boolean", default: false },
  },
});

if (!values["orgs-file"] || !values["out-dir"]) {
  console.error(
    "Usage: node 02-export-and-transform.mjs --orgs-file <orgs.txt> --out-dir <dir> [--infra-profile belayo] [--partner-skill-slugs <csv>] [--legacy-skill-hashes-file <json>] [--no-retire-legacy-skills]",
  );
  process.exit(2);
}

const legacySkillSlugs = parsePartnerSkillSlugs(values["partner-skill-slugs"], {
  disabled: Boolean(values["no-retire-legacy-skills"]),
});
const extraLegacyHashes = values["legacy-skill-hashes-file"]
  ? loadLegacySkillHashesFile(values["legacy-skill-hashes-file"])
  : null;

const belayoUrl = process.env.BELAYO_DATABASE_URL?.trim();
if (!belayoUrl) {
  console.error("Error: BELAYO_DATABASE_URL must be set.");
  process.exit(2);
}

const infraProfile = values["infra-profile"].trim();
if (!/^[a-z][a-z0-9-]{0,31}$/.test(infraProfile) || infraProfile === "default") {
  console.error(`Error: invalid --infra-profile ${JSON.stringify(infraProfile)}`);
  process.exit(2);
}

const orgIds = readOrgIdsFile(values["orgs-file"]);
const orgArr = uuidArrayLiteral(orgIds);
const cte = scopeCteSql(orgArr);
const outDir = path.resolve(values["out-dir"]);
fs.mkdirSync(outDir, { recursive: true });

const srcKeyEnv = process.env.BELAYO_APP_SECRETS_KEY?.trim();
const dstKeyEnv = process.env.PROD_APP_SECRETS_KEY?.trim();
const srcKey = srcKeyEnv ? decodeAes256Key(srcKeyEnv, "BELAYO_APP_SECRETS_KEY") : null;
const dstKey = dstKeyEnv ? decodeAes256Key(dstKeyEnv, "PROD_APP_SECRETS_KEY") : null;

function writeTableBundle(filename, rows) {
  const payload = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, payload, { encoding: "utf8", mode: 0o600 });
  const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
  return { file: filename, rows: rows.length, sha256 };
}

console.log(`=== Exporting ${orgIds.length} orgs from Belayo -> ${outDir} ===\n`);

const manifestTables = [];
const exportedByName = new Map();

for (const entry of MIGRATION_TABLES) {
  const name = fqName(entry);
  const cols = fetchTableColumns(belayoUrl, entry.schema, entry.table);
  if (cols.length === 0) {
    if (!entry.optional) throw new Error(`Required table missing on Belayo: ${name}`);
    continue;
  }

  const writableCols = cols
    .filter((c) => c.is_generated === "NEVER")
    .map((c) => c.column_name);
  const selectList = writableCols.map((c) => `t.${sqlQuoteIdent(c)}`).join(", ");

  let rows = psqlQueryJson(
    belayoUrl,
    `${cte} SELECT ${selectList} FROM ${entry.schema}.${entry.table} t WHERE ${entry.whereSql}`,
  );

  // Table-specific transforms
  if (name === "amux.apps") {
    rows = rows.map((r) => ({ ...r, infra_profile: infraProfile }));
    if (!writableCols.includes("infra_profile")) writableCols.push("infra_profile");
  } else if (name === "amux.app_lifecycle_operations") {
    rows = rows.map((r) => {
      const snap = r.snapshot && typeof r.snapshot === "object" ? r.snapshot : {};
      if (!("infraProfile" in snap)) {
        return { ...r, snapshot: { ...snap, infraProfile } };
      }
      return r;
    });
  } else if (name === "amux.app_secrets" && rows.length > 0) {
    if (!srcKey || !dstKey) {
      throw new Error(
        `Found ${rows.length} amux.app_secrets rows: both BELAYO_APP_SECRETS_KEY and PROD_APP_SECRETS_KEY are required for safe re-encryption.`,
      );
    }
    rows = rows.map((r) => reencryptAppSecretRow(r, srcKey, dstKey));
  } else if (name === "amux.app_env_vars") {
    const secretCount = rows.filter((r) => r.is_secret && r.ciphertext).length;
    if (secretCount > 0) {
      if (!srcKey || !dstKey) {
        throw new Error(
          `Found ${secretCount} secret amux.app_env_vars rows: both BELAYO_APP_SECRETS_KEY and PROD_APP_SECRETS_KEY are required for safe re-encryption.`,
        );
      }
      rows = rows.map((r) => reencryptAppEnvVarRow(r, srcKey, dstKey));
    }
  }

  exportedByName.set(name, rows);
  const filename = `${entry.group}_${entry.schema}_${entry.table}.jsonl`;
  const record = writeTableBundle(filename, rows);
  manifestTables.push({
    group: entry.group,
    schema: entry.schema,
    table: entry.table,
    columns: writableCols,
    ...record,
  });
  console.log(`  [${entry.group}] ${name.padEnd(38)} ${String(rows.length).padStart(6)} rows`);
}

// Retire unmodified official legacy Betly skills so Hangzhou Prod's projected
// Partner Capability Pack skills take over cleanly without duplicate active
// slugs; preserve customer-customized copies and report them for review.
let legacySkillsReport = null;
if (legacySkillSlugs.length > 0 && exportedByName.has("amux.team_skills")) {
  const belayoAmuxTables = new Set(listSchemaBaseTables(belayoUrl, "amux"));
  const marketHashSql =
    belayoAmuxTables.has("marketplace_skills") &&
    belayoAmuxTables.has("marketplace_skill_versions")
      ? belayoOfficialSkillHashesSql(legacySkillSlugs)
      : null;
  const marketHashRows = marketHashSql ? psqlQueryJson(belayoUrl, marketHashSql) : [];
  const officialHashesBySlug = mergeOfficialHashes(marketHashRows, extraLegacyHashes);

  const transformed = planAndTransformLegacySkills({
    teamSkills: exportedByName.get("amux.team_skills") ?? [],
    teamSkillVersions: exportedByName.get("amux.team_skill_versions") ?? [],
    teamSkillInstalls: exportedByName.get("amux.team_skill_installs") ?? [],
    targetSlugs: legacySkillSlugs,
    officialHashesBySlug,
  });
  legacySkillsReport = transformed.report;

  if (
    transformed.report.retired.length > 0 ||
    transformed.report.alreadyDeprecated.length > 0
  ) {
    exportedByName.set("amux.team_skills", transformed.teamSkills);
    const skillsMeta = manifestTables.find(
      (m) => m.schema === "amux" && m.table === "team_skills",
    );
    if (skillsMeta) {
      const updatedRec = writeTableBundle(skillsMeta.file, transformed.teamSkills);
      Object.assign(skillsMeta, updatedRec);
    }
  }
  if (transformed.report.removedInstallCount > 0 && exportedByName.has("amux.team_skill_installs")) {
    exportedByName.set("amux.team_skill_installs", transformed.teamSkillInstalls);
    const installsMeta = manifestTables.find(
      (m) => m.schema === "amux" && m.table === "team_skill_installs",
    );
    if (installsMeta) {
      const updatedRec = writeTableBundle(installsMeta.file, transformed.teamSkillInstalls);
      Object.assign(installsMeta, updatedRec);
    }
  }

  console.log();
  for (const line of formatLegacySkillsSummaryLines(transformed.report)) {
    console.log(`  ${line}`);
  }
}

// Synthesize G1: pre-seeded Partner Login Handoff bindings & identities
const { bindings, identities } = buildPreseededSsoRows({
  orgs: exportedByName.get("public.orgs") ?? [],
  publicUsers: exportedByName.get("public.users") ?? [],
  agents: exportedByName.get("amux.agents") ?? [],
});

const bindingCols = [
  "provider",
  "tenant_id",
  "org_id",
  "tenant_name",
  "permanent_code",
  "bound_by",
  "created_at",
  "updated_at",
];
const identityCols = [
  "provider",
  "tenant_id",
  "subject",
  "org_id",
  "user_id",
  "created_at",
  "last_login_at",
];

const bindingRec = writeTableBundle("G1_amux_sso_org_bindings.jsonl", bindings);
const identityRec = writeTableBundle("G1_amux_sso_identities.jsonl", identities);
manifestTables.push({
  group: "G1",
  schema: "amux",
  table: "sso_org_bindings",
  columns: bindingCols,
  ...bindingRec,
});
manifestTables.push({
  group: "G1",
  schema: "amux",
  table: "sso_identities",
  columns: identityCols,
  ...identityRec,
});
console.log(`  [G1] ${"amux.sso_org_bindings (synthesized)".padEnd(38)} ${String(bindings.length).padStart(6)} rows`);
console.log(`  [G1] ${"amux.sso_identities (synthesized)".padEnd(38)} ${String(identities.length).padStart(6)} rows`);

// Write OSS prefix / key inventory for 04-sync-oss.sh
const teamIds = (exportedByName.get("amux.teams") ?? []).map((t) => t.id);
const blobKeys = (exportedByName.get("amux.amuxc_blobs") ?? [])
  .map((b) => b.oss_key)
  .filter(Boolean);
const skillKeys = (exportedByName.get("amux.team_skill_versions") ?? [])
  .map((v) => v.oss_key || v.storage_key || v.bundle_key)
  .filter(Boolean);

fs.writeFileSync(
  path.join(outDir, "oss-prefixes.json"),
  JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      orgIds,
      teamIds,
      blobKeys,
      skillKeys,
    },
    null,
    2,
  ) + "\n",
  { encoding: "utf8", mode: 0o600 },
);

const manifest = {
  version: 1,
  exportedAt: new Date().toISOString(),
  orgCount: orgIds.length,
  orgIds,
  infraProfile,
  reencryptedSecrets: Boolean(srcKey && dstKey && !srcKey.equals(dstKey)),
  legacySkills: legacySkillsReport,
  tables: manifestTables,
};
fs.writeFileSync(
  path.join(outDir, "manifest.json"),
  JSON.stringify(manifest, null, 2) + "\n",
  { encoding: "utf8", mode: 0o600 },
);

console.log(`\n✓ Export complete. Manifest: ${path.join(outDir, "manifest.json")}`);
console.log("  REMINDER: Do NOT commit the bundle directory — it contains production tenant data.");
