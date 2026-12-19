import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill from https://github.com/quark-clouddrive/quarkclouddrive_offical.
 * Install is `npx skills add https://github.com/quark-clouddrive/quarkclouddrive_offical/skills --skill quarkclouddrive`.
 * The daemon adds `-g -y` so the copy lands in ~/.agents/skills/quarkclouddrive.
 * A pack only pins the slug once the team registry has it.
 */
export const QUARK_SKILL_SLUGS = ["quarkclouddrive"] as const;

/**
 * Not an npm package, and not a global `quarkclouddrive` binary. The current
 * installer removes that legacy command. The CLI entry is
 * `scripts/quark-drive.cjs`, run with Node. Verified on 2026-12-19:
 * `node scripts/quark-drive.cjs --version` printed `1.0.26-b8b542bf`.
 *
 * First use runs the skill's install.sh, which downloads that CLI. Login is
 * `login`: browser OAuth, and the command waits until authorization finishes
 * or times out. The password is not stored. Signed-out `get-user-info` exits
 * 1 and prints `未登录`.
 *
 * macOS, Linux, and Windows WSL are supported. Native Windows is not.
 * Node.js 16 or newer is required; the official installer checks for it.
 */
export const QUARK_CONNECTOR: CapabilityPackConnector = {
  key: "quarkclouddrive",
  npmPackage: "quarkclouddrive",
  lockedVersion: "1.0.26",
  detectBin: "quarkclouddrive",
  detectArgs: ["--version"],
  minVersion: "1.0.26",
  loginCheckArgs: ["get-user-info"],
  loginArgs: ["login"],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const QUARK_PACK_SLUG = "quarkclouddrive";

export const QUARK_SKILL_SOURCE =
  "https://github.com/quark-clouddrive/quarkclouddrive_offical/skills";

export type QuarkDriveOs = "mac" | "windows" | "other";

/** Native Windows is unsupported. `other` is Linux, including Windows WSL. */
export function quarkDriveInstallAllowed(os: QuarkDriveOs): boolean {
  return os !== "windows";
}

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveQuarkCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of QUARK_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: QUARK_PACK_SLUG,
      displayName: "夸克网盘",
      summary:
        "夸克网盘官方 Skill。首次使用安装 CLI，浏览器 OAuth 登录，不保存密码。支持 macOS、Linux 和 Windows WSL。",
      skills,
      connectors: [QUARK_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeQuarkSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveQuarkCapabilityPack(registry);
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
