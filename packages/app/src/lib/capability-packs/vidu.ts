import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill in shengshu-ai/vidu-skills. Frontmatter name is `vidu-skills`.
 * The daemon copies that repository into ~/.agents/skills/vidu-skills.
 * A pack only pins the slug once the team registry has it.
 */
export const VIDU_SKILL_SLUGS = ["vidu-skills"] as const;

/**
 * Official npm package `vidu-cli` 0.2.48. The postinstall downloads a platform
 * binary for macOS, Linux, and Windows x64. The companion skill requires
 * vidu-cli 0.2.36 or newer.
 *
 * Auth is the `VIDU_TOKEN` environment variable from the Vidu platform.
 * `vidu-cli quota credit` is the signed-in check: without the token it exits 1
 * and prints `VIDU_TOKEN not set`. China accounts use service.vidu.cn.
 */
export const VIDU_CONNECTOR: CapabilityPackConnector = {
  key: "vidu-cli",
  npmPackage: "vidu-cli",
  lockedVersion: "0.2.48",
  detectBin: "vidu-cli",
  detectArgs: ["--version"],
  minVersion: "0.2.36",
  loginCheckArgs: ["quota", "credit"],
  loginArgs: [],
  loginMode: "token",
  source: "npm",
  registryUrl: null,
};

export const VIDU_PACK_SLUG = "vidu";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveViduCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of VIDU_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: VIDU_PACK_SLUG,
      displayName: "Vidu",
      summary: "Vidu 官方 CLI vidu-cli。登录用平台 VIDU_TOKEN。支持 macOS、Linux 与 Windows x64。",
      skills,
      connectors: [VIDU_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeViduSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveViduCapabilityPack(registry);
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
