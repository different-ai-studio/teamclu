import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official CLI skill published with LibTV CLI 1.0.2. Frontmatter name is
 * `libtv-cli`. The daemon unpacks the matching skill zip into
 * ~/.agents/skills/libtv-cli. A pack only pins the slug once the team
 * registry has it.
 *
 * The older libtv-labs/libtv-skills package still asks for LIBTV_ACCESS_KEY.
 * The official CLI page says the CLI replaced that skill, so this pack uses
 * the CLI skill.
 */
export const LIBTV_SKILL_SLUGS = ["libtv-cli"] as const;

/**
 * Not an npm package. The daemon runs the official install script
 * `https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh`
 * with `LIBTV_CLI_VERSION=1.0.2` when the connector key is `libtv`.
 * The script installs `~/.libtv/libtv` on macOS and Linux only.
 *
 * `libtv login web` prints a browser URL and waits for the local callback.
 * `libtv account list` is the signed-in check: signed out, it exits 1 and
 * prints `未登录`.
 */
export const LIBTV_CONNECTOR: CapabilityPackConnector = {
  key: "libtv",
  npmPackage: "libtv",
  lockedVersion: "1.0.2",
  detectBin: "libtv",
  detectArgs: ["--version"],
  minVersion: "1.0.2",
  loginCheckArgs: ["account", "list"],
  loginArgs: ["login", "web"],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const LIBTV_PACK_SLUG = "libtv";

export type LibtvOs = "mac" | "windows" | "other";

/** The official installer supports macOS and Linux. */
export function libtvInstallAllowed(os: LibtvOs): boolean {
  return os === "mac" || os === "other";
}

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveLibtvCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of LIBTV_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: LIBTV_PACK_SLUG,
      displayName: "LibTV",
      summary: "LibTV 官方 CLI。安装走官方脚本，浏览器登录，凭证留在本机。支持 macOS 与 Linux。",
      skills,
      connectors: [LIBTV_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeLibtvSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveLibtvCapabilityPack(registry);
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
