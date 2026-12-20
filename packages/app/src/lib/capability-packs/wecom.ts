import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * The 15 skills shipped with WeComTeam/wecom-cli. A pack only references
 * slugs the team registry already has; the rest are reported as missing
 * so an admin can publish them and edit the pack.
 */
export const WECOM_SKILL_SLUGS = [
  "wecomcli-calendar",
  "wecomcli-contact",
  "wecomcli-disk",
  "wecomcli-doc",
  "wecomcli-doc-manage",
  "wecomcli-email",
  "wecomcli-media",
  "wecomcli-meeting",
  "wecomcli-message",
  "wecomcli-pptx",
  "wecomcli-shared",
  "wecomcli-sheet",
  "wecomcli-smartpage",
  "wecomcli-smartsheet",
  "wecomcli-todo",
] as const;

/** Locked to the published 1.3.4. A newer release is a catalog edit, not an automatic upgrade. */
export const WECOM_CONNECTOR: CapabilityPackConnector = {
  key: "wecom-cli",
  npmPackage: "@wecom/cli",
  lockedVersion: "1.3.4",
  detectBin: "wecom-cli",
  detectArgs: ["--version"],
  minVersion: "1.2.1",
  loginCheckArgs: ["auth", "show", "--status"],
  loginArgs: ["auth", "init", "--noninteractive", "--output-qrcode"],
  loginMode: "qrcode",
  source: "npm",
  registryUrl: null,
};

export const WECOM_PACK_SLUG = "wecom";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveWecomCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of WECOM_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: WECOM_PACK_SLUG,
      displayName: "企业微信",
      summary: "企业微信官方 CLI（@wecom/cli）和 wecomcli-* 技能。CLI 锁定版本，凭证留在本机。",
      skills,
      connectors: [WECOM_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

/**
 * Pins to add or keep for the WeCom pack.
 *
 * Skills already pinned keep their version. Skills that have since appeared in
 * the registry are added at the registry's latest version. Clicking "pin
 * registry skills" must not move every existing pin to latest.
 */
export function mergeWecomSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveWecomCapabilityPack(registry);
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
