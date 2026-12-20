import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill in MiniMax-AI/cli (`skill/SKILL.md`). Frontmatter name is
 * `mmx-cli`. The daemon copies that directory into ~/.agents/skills/mmx-cli.
 * A pack only pins the slug once the team registry has it.
 */
export const MINIMAX_SKILL_SLUGS = ["mmx-cli"] as const;

/**
 * Official npm package `mmx-cli` 1.0.31, command `mmx`. Requires Node.js 18+.
 *
 * `mmx auth login` is interactive and refuses to start unless stdin and stdout
 * are a TTY. The capability-pack login runs without a TTY, so this connector
 * uses token mode. A member sets `MINIMAX_API_KEY` in the key vault, or runs
 * `mmx auth login` in a local terminal (OAuth or `--api-key`). The check is
 * `mmx auth status`: signed out, 1.0.31 exits 3 and prints `No credentials found`.
 *
 * Needs a MiniMax Token Plan or API permission. China and global regions are
 * detected from the key.
 */
export const MINIMAX_CONNECTOR: CapabilityPackConnector = {
  key: "mmx",
  npmPackage: "mmx-cli",
  lockedVersion: "1.0.31",
  detectBin: "mmx",
  detectArgs: ["--version"],
  minVersion: "1.0.31",
  loginCheckArgs: ["auth", "status"],
  loginArgs: [],
  loginMode: "token",
  source: "npm",
  registryUrl: null,
};

export const MINIMAX_PACK_SLUG = "minimax";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveMinimaxCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of MINIMAX_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: MINIMAX_PACK_SLUG,
      displayName: "MiniMax / 海螺",
      summary: "MiniMax 官方 CLI mmx-cli。登录用 MINIMAX_API_KEY，或在本机终端运行 mmx auth login。凭证留在本机。",
      skills,
      connectors: [MINIMAX_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeMinimaxSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveMinimaxCapabilityPack(registry);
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
