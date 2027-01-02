// Legacy partner skill retirement for Belayo -> Hangzhou Prod migration.
//
// When a migrated Belayo organization is bound to a partner (e.g. `betly`),
// Hangzhou Prod projects the partner's managed capability pack and its skills
// onto every team in that org. Any unmodified legacy copy of those same slugs
// left over in `amux.team_skills` would shadow the projected partner skill
// (which uses the new decoupled CLI instead of Belayo's shared cloud-token).
//
// Policy (docs/specs/2027-01-01-partner-capability-packs-design.md §4.3):
//   - Unmodified official legacy copy -> mark `status = 'deprecated'`,
//     `superseded_by = slug`, `upstream_subscribed = false`, and drop its
//     stale `team_skill_installs` rows so the projected partner skill takes
//     over cleanly without duplicate-slug ambiguity.
//   - Customer-customized copy -> preserve untouched (`status` unchanged) and
//     report clearly in precheck/export/import output for operator review.

import fs from "node:fs";

export const DEFAULT_PARTNER_PROVIDER = "betly";

export const DEFAULT_BETLY_LEGACY_SKILL_SLUGS = Object.freeze([
  "dynamic-query",
  "feedback-summary",
  "coach-commission",
  "id-number-lookup",
  "create-ticket",
]);

/**
 * Parse a comma-separated CLI flag of partner skill slugs.
 * Returns the default Betly list when omitted.
 */
export function parsePartnerSkillSlugs(raw, { disabled = false } = {}) {
  if (disabled) return [];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return [...DEFAULT_BETLY_LEGACY_SKILL_SLUGS];
  }
  const seen = new Set();
  const out = [];
  for (const part of String(raw).split(",")) {
    const slug = part.trim().toLowerCase();
    if (!slug) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
      throw new Error(`Invalid legacy skill slug: ${JSON.stringify(part)}`);
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/**
 * Load an optional JSON file mapping `{ "<slug>": ["<sha256>", ...] }`
 * (or `{ "<slug>": "<sha256>" }`) into `Map<string, Set<string>>`.
 */
export function loadLegacySkillHashesFile(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Legacy skill hashes file must be a JSON object: ${filePath}`);
  }
  const map = new Map();
  for (const [slugRaw, val] of Object.entries(raw)) {
    const slug = String(slugRaw).trim().toLowerCase();
    if (!slug) continue;
    const list = Array.isArray(val) ? val : [val];
    const set = map.get(slug) ?? new Set();
    for (const h of list) {
      if (typeof h !== "string" || !/^[a-f0-9]{64}$/i.test(h.trim())) {
        throw new Error(`Invalid sha256 content_hash for slug ${slug}: ${JSON.stringify(h)}`);
      }
      set.add(h.trim().toLowerCase());
    }
    map.set(slug, set);
  }
  return map;
}

/**
 * Merge official content hashes discovered from Belayo's
 * `amux.marketplace_skill_versions` with any extra operator-supplied map.
 */
export function mergeOfficialHashes(marketplaceVersionRows = [], extraHashMap = null) {
  const out = new Map();
  const add = (slugRaw, hashRaw) => {
    const slug = String(slugRaw ?? "").trim().toLowerCase();
    const hash = String(hashRaw ?? "").trim().toLowerCase();
    if (!slug || !hash) return;
    let set = out.get(slug);
    if (!set) {
      set = new Set();
      out.set(slug, set);
    }
    set.add(hash);
  };

  for (const row of marketplaceVersionRows) {
    add(row.slug, row.content_hash);
  }
  if (extraHashMap) {
    for (const [slug, hashes] of extraHashMap.entries()) {
      for (const h of hashes) add(slug, h);
    }
  }
  return out;
}

/**
 * Read-only SQL query to collect every historical official content_hash
 * published on Belayo's marketplace for the given legacy slugs.
 */
export function belayoOfficialSkillHashesSql(slugs) {
  if (!slugs || slugs.length === 0) return null;
  const quoted = slugs.map((s) => `'${String(s).replace(/'/g, "''")}'`).join(", ");
  return `
SELECT lower(ms.slug) AS slug, lower(mv.content_hash) AS content_hash
FROM amux.marketplace_skills ms
JOIN amux.marketplace_skill_versions mv ON mv.skill_id = ms.id
WHERE lower(ms.slug) IN (${quoted})
  AND mv.content_hash IS NOT NULL
`;
}

/**
 * Build `skill_id -> latest content_hash` from `amux.team_skill_versions`.
 */
function buildLatestHashMap(teamSkills, teamSkillVersions) {
  const versionsBySkill = new Map();
  for (const v of teamSkillVersions) {
    const list = versionsBySkill.get(v.skill_id) ?? [];
    list.push(v);
    versionsBySkill.set(v.skill_id, list);
  }

  const latestHashBySkill = new Map();
  for (const skill of teamSkills) {
    const versions = versionsBySkill.get(skill.id);
    if (!versions || versions.length === 0) continue;
    let picked = versions.find((v) => Number(v.version) === Number(skill.latest_version));
    if (!picked) {
      picked = versions.reduce((best, cur) =>
        Number(cur.version) > Number(best.version) ? cur : best,
      );
    }
    if (picked?.content_hash) {
      latestHashBySkill.set(skill.id, String(picked.content_hash).trim().toLowerCase());
    }
  }
  return latestHashBySkill;
}

/**
 * Classify migrated `amux.team_skills` rows against partner legacy slugs,
 * retiring unmodified official copies and preserving customer customizations.
 */
export function planAndTransformLegacySkills({
  teamSkills = [],
  teamSkillVersions = [],
  teamSkillInstalls = [],
  targetSlugs = DEFAULT_BETLY_LEGACY_SKILL_SLUGS,
  officialHashesBySlug = new Map(),
  partnerProvider = DEFAULT_PARTNER_PROVIDER,
  nowIso = new Date().toISOString(),
} = {}) {
  const normalizedSlugs = [...new Set(targetSlugs.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  const targetSet = new Set(normalizedSlugs);

  if (targetSet.size === 0 || teamSkills.length === 0) {
    return {
      teamSkills: [...teamSkills],
      teamSkillInstalls: [...teamSkillInstalls],
      report: {
        partnerProvider,
        targetSlugs: normalizedSlugs,
        retired: [],
        preservedCustomized: [],
        alreadyDeprecated: [],
        removedInstallCount: 0,
      },
    };
  }

  const latestHashBySkill = buildLatestHashMap(teamSkills, teamSkillVersions);
  const retired = [];
  const preservedCustomized = [];
  const alreadyDeprecated = [];
  const retiredSkillIds = new Set();

  const transformedSkills = teamSkills.map((skill) => {
    const slug = String(skill.slug ?? "").trim().toLowerCase();
    if (!targetSet.has(slug)) {
      return skill;
    }

    const contentHash = latestHashBySkill.get(skill.id) ?? null;

    if (skill.status === "deprecated") {
      alreadyDeprecated.push({
        skillId: skill.id,
        teamId: skill.team_id,
        slug,
        origin: skill.origin ?? "local",
        latestVersion: skill.latest_version ?? 0,
        contentHash,
      });
      // Ensure deprecated legacy rows cannot be re-aligned by marketplace lazy align.
      if (skill.upstream_subscribed) {
        return {
          ...skill,
          upstream_subscribed: false,
          ...(Object.prototype.hasOwnProperty.call(skill, "upstream_detached_at")
            ? { upstream_detached_at: skill.upstream_detached_at ?? nowIso }
            : {}),
        };
      }
      return skill;
    }

    const upstreamSlug = skill.upstream_slug ? String(skill.upstream_slug).trim().toLowerCase() : null;
    const isSubscribedMarketplace =
      skill.origin === "marketplace" &&
      Boolean(skill.upstream_subscribed) &&
      (!upstreamSlug || upstreamSlug === slug);

    const knownHashes = officialHashesBySlug?.get(slug);
    const isKnownOfficialHash = Boolean(contentHash && knownHashes?.has(contentHash));

    if (isSubscribedMarketplace || isKnownOfficialHash) {
      const reason = isSubscribedMarketplace ? "marketplace_subscribed" : "official_content_hash";
      retiredSkillIds.add(skill.id);
      retired.push({
        skillId: skill.id,
        teamId: skill.team_id,
        slug,
        origin: skill.origin ?? "local",
        latestVersion: skill.latest_version ?? 0,
        contentHash,
        reason,
      });

      const next = {
        ...skill,
        status: "deprecated",
      };
      if (Object.prototype.hasOwnProperty.call(skill, "superseded_by")) {
        next.superseded_by = slug;
      }
      if (Object.prototype.hasOwnProperty.call(skill, "upstream_subscribed")) {
        next.upstream_subscribed = false;
      }
      if (Object.prototype.hasOwnProperty.call(skill, "upstream_detached_at")) {
        next.upstream_detached_at = skill.upstream_detached_at ?? nowIso;
      }
      if (Object.prototype.hasOwnProperty.call(skill, "updated_at")) {
        next.updated_at = nowIso;
      }
      return next;
    }

    preservedCustomized.push({
      skillId: skill.id,
      teamId: skill.team_id,
      slug,
      origin: skill.origin ?? "local",
      upstreamSubscribed: Boolean(skill.upstream_subscribed),
      latestVersion: skill.latest_version ?? 0,
      contentHash,
      reason: "customized_or_unknown_hash",
    });
    return skill;
  });

  let removedInstallCount = 0;
  const filteredInstalls = teamSkillInstalls.filter((inst) => {
    if (retiredSkillIds.has(inst.skill_id)) {
      removedInstallCount++;
      return false;
    }
    return true;
  });

  return {
    teamSkills: transformedSkills,
    teamSkillInstalls: filteredInstalls,
    report: {
      partnerProvider,
      targetSlugs: normalizedSlugs,
      retired,
      preservedCustomized,
      alreadyDeprecated,
      removedInstallCount,
    },
  };
}

/**
 * Render concise human-readable summary lines for precheck / export / import logs.
 */
export function formatLegacySkillsSummaryLines(report) {
  if (!report) return [];
  const lines = [
    `Partner (${report.partnerProvider}) legacy skills: retired=${report.retired.length} (dropped ${report.removedInstallCount} stale install(s)), preserved_customized=${report.preservedCustomized.length}, already_deprecated=${report.alreadyDeprecated.length}`,
  ];
  for (const item of report.preservedCustomized) {
    const hashShort = item.contentHash ? item.contentHash.slice(0, 12) : "none";
    lines.push(
      `  ⚠ PRESERVED customized legacy skill: team=${item.teamId} slug=${item.slug} origin=${item.origin} v${item.latestVersion} hash=${hashShort} (review manually; partner skill will NOT override active local copy)`,
    );
  }
  return lines;
}
