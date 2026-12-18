import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Skills shipped with larksuite/cli (`skills/` on main, @larksuite/cli 1.0.101).
 * A pack only references slugs the team registry already has; the rest are
 * reported as missing so an admin can publish them and edit the pack.
 */
export const FEISHU_SKILL_SLUGS = [
  "lark-approval",
  "lark-apps",
  "lark-attendance",
  "lark-base",
  "lark-calendar",
  "lark-contact",
  "lark-doc",
  "lark-drive",
  "lark-event",
  "lark-im",
  "lark-mail",
  "lark-markdown",
  "lark-meeting",
  "lark-note",
  "lark-okr",
  "lark-openapi-explorer",
  "lark-shared",
  "lark-sheets",
  "lark-skill-maker",
  "lark-slides",
  "lark-task",
  "lark-whiteboard",
  "lark-wiki",
  "lark-workflow-meeting-summary",
  "lark-workflow-standup-report",
] as const;

/**
 * Locked to the published 1.0.101. A newer release is a catalog edit, not an
 * automatic upgrade. Login is the device flow: the CLI prints a verification
 * URL and waits, which is the device-code sign-in the daemon already runs.
 */
export const FEISHU_CONNECTOR: CapabilityPackConnector = {
  key: "lark-cli",
  npmPackage: "@larksuite/cli",
  lockedVersion: "1.0.101",
  detectBin: "lark-cli",
  detectArgs: ["--version"],
  minVersion: "1.0.101",
  loginCheckArgs: ["auth", "status", "--verify"],
  loginArgs: ["auth", "login", "--recommend"],
  loginMode: "device_code",
  source: "npm",
  registryUrl: null,
};

export const FEISHU_PACK_SLUG = "feishu";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveFeishuCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of FEISHU_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: FEISHU_PACK_SLUG,
      displayName: "飞书",
      summary: "飞书官方 CLI（@larksuite/cli）和 lark-* 技能。CLI 锁定版本，凭证留在本机。",
      skills,
      connectors: [FEISHU_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

/**
 * Pins to add or keep for the Feishu pack.
 *
 * Skills already pinned keep their version. Skills that have since appeared in
 * the registry are added at the registry's latest version. Clicking "pin
 * registry skills" must not move every existing pin to latest.
 */
export function mergeFeishuSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveFeishuCapabilityPack(registry);
  const pinnedVersion = new Map(pinned.map((skill) => [skill.slug, skill.version]));
  const available = resolved.pack.skills ?? [];
  return {
    skills: available.map((skill) => ({
      slug: skill.slug,
      version: pinnedVersion.get(skill.slug) ?? skill.version,
    })),
    missingFromRegistry: resolved.missingSkillSlugs,
    unpinnedSlugs: available
      .filter((skill) => !pinnedVersion.has(skill.slug))
      .map((skill) => skill.slug),
  };
}
