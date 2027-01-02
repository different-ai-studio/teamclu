// CLI parsing and discovered-org formatting helpers for 01-precheck.mjs.
// Kept pure so they can be unit-tested without a live PostgreSQL instance.

import { parseArgs } from "node:util";

export const PRECHECK_USAGE =
  "Usage: node 01-precheck.mjs (--orgs-file <orgs.txt> | --discover-orgs [--write-orgs-file <out.txt>]) [--belayo-only] [--show-conflicts] [--partner-skill-slugs <csv>] [--legacy-skill-hashes-file <json>] [--no-retire-legacy-skills]";

export function resolvePrecheckConfig(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "orgs-file": { type: "string" },
      "discover-orgs": { type: "boolean", default: false },
      "write-orgs-file": { type: "string" },
      "belayo-only": { type: "boolean", default: false },
      "show-conflicts": { type: "boolean", default: false },
      "partner-skill-slugs": { type: "string" },
      "legacy-skill-hashes-file": { type: "string" },
      "no-retire-legacy-skills": { type: "boolean", default: false },
    },
    strict: true,
  });

  const orgsFile = values["orgs-file"]?.trim() || null;
  const writeOrgsFile = values["write-orgs-file"]?.trim() || null;
  const discoverOrgs = Boolean(values["discover-orgs"] || writeOrgsFile);
  const belayoOnly = Boolean(values["belayo-only"]);
  const showConflicts = Boolean(values["show-conflicts"]);
  const partnerSkillSlugsRaw = values["partner-skill-slugs"]?.trim() || null;
  const legacySkillHashesFile = values["legacy-skill-hashes-file"]?.trim() || null;
  const noRetireLegacySkills = Boolean(values["no-retire-legacy-skills"]);

  if (orgsFile && discoverOrgs) {
    throw new Error("Cannot combine --orgs-file with --discover-orgs/--write-orgs-file.");
  }
  if (!orgsFile && !discoverOrgs) {
    throw new Error(`Specify either --orgs-file <orgs.txt> or --discover-orgs.\n${PRECHECK_USAGE}`);
  }

  const belayoUrl = env.BELAYO_DATABASE_URL?.trim() || "";
  const prodUrl = env.PROD_DATABASE_URL?.trim() || "";
  if (!belayoUrl) {
    throw new Error("BELAYO_DATABASE_URL must be set.");
  }
  if (!belayoOnly && !prodUrl) {
    throw new Error(
      "PROD_DATABASE_URL must be set (or pass --belayo-only to inspect Belayo without a Prod connection).",
    );
  }

  return {
    orgsFile,
    discoverOrgs,
    writeOrgsFile,
    belayoOnly,
    showConflicts,
    partnerSkillSlugsRaw,
    legacySkillHashesFile,
    noRetireLegacySkills,
    belayoUrl,
    prodUrl: belayoOnly ? null : prodUrl,
    belayoAppSecretsKey: env.BELAYO_APP_SECRETS_KEY?.trim() || null,
  };
}

export function formatDiscoveredOrgsFile(rows) {
  const lines = [
    "# Discovered active Belayo organizations (DO NOT COMMIT TO GIT)",
    "# Format: <org_id>  # <name> | teams=<n> actors=<n> sessions=<n> apps=<n> staff=<n>",
  ];
  for (const row of rows) {
    const safeName = String(row.name ?? "")
      .replace(/[\r\n#]+/g, " ")
      .trim() || "(unnamed)";
    lines.push(
      `${String(row.id).toLowerCase()}  # ${safeName} | teams=${row.teams ?? 0} actors=${row.actors ?? 0} sessions=${row.sessions ?? 0} apps=${row.apps ?? 0} staff=${row.staff_users ?? 0}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
