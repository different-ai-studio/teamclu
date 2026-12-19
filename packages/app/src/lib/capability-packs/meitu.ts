import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skills package name used by `meitu skills install meituhub-skills`.
 * That install talks to the Meitu gateway and needs a signed-in account, so
 * the daemon instead copies the public meitu/meitu-skills directories into
 * ~/.agents/skills. A pack only pins this slug once the team registry has it.
 * The repository ships more skill folders than one pack can pin (50).
 */
export const MEITU_SKILL_SLUGS = ["meituhub-skills"] as const;

/**
 * Official npm package `meitu-cli` 2.1.45, command `meitu`. Requires Node.js 18+.
 *
 * `meitu auth login --json --no-open-browser` prints `login_url` and polls until
 * the member finishes in the browser. `meitu auth verify --json` is the
 * signed-in check: with no IAM session and no AK/SK it exits 3 and prints
 * `credentials not configured`. Open-platform AK/SK can also be set as
 * `MEITU_OPENAPI_ACCESS_KEY` and `MEITU_OPENAPI_SECRET_KEY`.
 */
export const MEITU_CONNECTOR: CapabilityPackConnector = {
  key: "meitu",
  npmPackage: "meitu-cli",
  lockedVersion: "2.1.45",
  detectBin: "meitu",
  detectArgs: ["--version"],
  minVersion: "2.1.45",
  loginCheckArgs: ["auth", "verify", "--json"],
  loginArgs: ["auth", "login", "--json", "--no-open-browser"],
  loginMode: "device_code",
  source: "npm",
  registryUrl: null,
};

export const MEITU_PACK_SLUG = "meitu";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveMeituCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of MEITU_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: MEITU_PACK_SLUG,
      displayName: "美图",
      summary: "美图官方 CLI meitu-cli。浏览器登录美图账号，或配置开放平台 AK/SK。凭证留在本机。",
      skills,
      connectors: [MEITU_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeMeituSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveMeituCapabilityPack(registry);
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
