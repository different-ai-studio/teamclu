import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * The skill the official installer writes to ~/.agents/skills/douyin-open-cli.
 * A pack only pins it once the team registry has that slug.
 */
export const DOUYIN_SKILL_SLUGS = ["douyin-open-cli"] as const;

/**
 * Not an npm package. The daemon runs the official install.sh / install.ps1
 * when the connector key is `douyin-open-cli`. `lockedVersion` is the oldest
 * release whose login commands this pack calls; the official CLI updates itself.
 *
 * Login is two steps: `--begin` returns a PNG path and exits, then `--complete`
 * after the member has scanned.
 */
export const DOUYIN_CONNECTOR: CapabilityPackConnector = {
  key: "douyin-open-cli",
  npmPackage: "douyin-open-cli",
  lockedVersion: "1.0.6",
  detectBin: "douyin-open-cli",
  detectArgs: ["--version"],
  minVersion: "1.0.6",
  loginCheckArgs: ["auth", "status"],
  loginArgs: ["auth", "login", "--begin"],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const DOUYIN_PACK_SLUG = "douyin";

const DOUYIN_COMPLETE_ARGS = ["auth", "login", "--complete"] as const;

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

function isDouyinConnector(connector: CapabilityPackConnector): boolean {
  return connector.key === "douyin-open-cli" || connector.detectBin === "douyin-open-cli";
}

/** `pending` while the QR is waiting, `success` once a ticket exists. */
export function douyinAuthStatus(output: string): "pending" | "success" | null {
  const compact = output.replace(/\s+/g, "");
  if (/"status":"(success|authorized|ok)"/.test(compact) || compact.includes('"logged_in":true')) {
    return "success";
  }
  if (/"status":"pending"/.test(compact) || compact.includes('"qr_image_path":')) {
    return "pending";
  }
  return null;
}

/**
 * The command to run after `auth login --begin` prints a QR.
 *
 * Returns null when this is not Douyin, the command failed, or the CLI
 * already has a ticket. A pending scan returns the `--complete` command;
 * the panel waits for the member to confirm before running it.
 */
export function nextDouyinLogin(
  connector: CapabilityPackConnector,
  output: string,
  exitCode: number | null,
): CapabilityPackConnector | null {
  if (!isDouyinConnector(connector) || exitCode !== 0) return null;
  if (douyinAuthStatus(output) !== "pending") return null;
  return { ...connector, loginArgs: [...DOUYIN_COMPLETE_ARGS], loginMode: "browser" };
}

export function resolveDouyinCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of DOUYIN_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: DOUYIN_PACK_SLUG,
      displayName: "抖音",
      summary: "抖音开放平台官方命令行。安装走官方脚本，扫码授权，凭证留在本机。",
      skills,
      connectors: [DOUYIN_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeDouyinSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveDouyinCapabilityPack(registry);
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
