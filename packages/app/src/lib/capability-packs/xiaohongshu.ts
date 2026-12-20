import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * The skill shipped with jackwener/xiaohongshu-cli. A pack only pins it once
 * the team registry has that slug. The daemon installs the CLI with uv.
 */
export const XIAOHONGSHU_SKILL_SLUGS = ["xiaohongshu-cli"] as const;

/**
 * PyPI `xiaohongshu-cli` 0.6.4, command `xhs`. Not installed with npm: the
 * daemon runs `uv tool install` when the connector key is `xhs`.
 * `xhs login --qrcode` draws a QR in the terminal and waits.
 */
export const XIAOHONGSHU_CONNECTOR: CapabilityPackConnector = {
  key: "xhs",
  npmPackage: "xiaohongshu-cli",
  lockedVersion: "0.6.4",
  detectBin: "xhs",
  detectArgs: ["--version"],
  minVersion: "0.6.4",
  loginCheckArgs: ["status"],
  loginArgs: ["login", "--qrcode"],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const XIAOHONGSHU_PACK_SLUG = "xiaohongshu";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveXiaohongshuCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of XIAOHONGSHU_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: XIAOHONGSHU_PACK_SLUG,
      displayName: "小红书",
      summary: "社区 CLI xiaohongshu-cli，用 uv 安装。扫码登录，凭证留在本机。",
      skills,
      connectors: [XIAOHONGSHU_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeXiaohongshuSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveXiaohongshuCapabilityPack(registry);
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
