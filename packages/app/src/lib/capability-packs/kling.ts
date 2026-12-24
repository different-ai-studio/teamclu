import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Skill the official plugin installer writes to ~/.agents/skills/kling-ai-plugin.
 * Frontmatter name is `kling-ai-plugin`. A pack only pins it once the team
 * registry has that slug.
 */
export const KLING_SKILL_SLUGS = ["kling-ai-plugin"] as const;

/**
 * China plugin `@klingai/plugin-cn` 1.3.8. The npm bin is `plugin-cn`; the
 * installer writes the shared CLI to ~/.kling/bin/kling-plugin. The daemon
 * runs that official install when the connector key is `kling-plugin`.
 *
 * `kling-plugin login` opens a browser OAuth page for a klingai.com account
 * and waits on a local callback. `kling-plugin who_am_i` is the signed-in
 * check: signed out, it exits 1 and prints `当前端点尚无登录态`.
 *
 * The global package `@klingai/plugin-global` is a different region. Installing
 * it for a China account makes login fail, so this pack stays on the China
 * package. The companion skill requires plugin 1.3.5 or newer.
 */
export const KLING_CONNECTOR: CapabilityPackConnector = {
  key: "kling-plugin",
  npmPackage: "@klingai/plugin-cn",
  lockedVersion: "1.3.8",
  detectBin: "kling-plugin",
  detectArgs: ["--version"],
  minVersion: "1.3.5",
  loginCheckArgs: ["who_am_i"],
  loginArgs: ["login"],
  loginMode: "browser",
  source: "npm",
  registryUrl: "https://registry.npmjs.org",
};

export const KLING_PACK_SLUG = "kling";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveKlingCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of KLING_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: KLING_PACK_SLUG,
      displayName: "可灵",
      summary: "可灵国内站官方插件 @klingai/plugin-cn。命令是 kling-plugin，浏览器登录 klingai.com，凭证留在本机。",
      skills,
      connectors: [KLING_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeKlingSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveKlingCapabilityPack(registry);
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
