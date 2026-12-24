import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill zip from 知乎数据开放平台. Frontmatter name is `zhihu`.
 * A pack only pins it once the team registry has that slug. The daemon
 * also copies the unpacked skill to ~/.agents/skills/zhihu so the local
 * agent can see the CLI protocol, setup scripts, and references.
 */
export const ZHIHU_SKILL_SLUGS = ["zhihu"] as const;

export const ZHIHU_SKILL_ZIP_URL =
  "https://developer-cdn.zhihu.com/zhihu-cli/releases/stable/skill/zhihu-cli-skill.zip";

/**
 * Not an npm package. The daemon downloads the official skill zip and runs
 * `scripts/setup.sh` or `scripts/setup.ps1` when the connector key is
 * `zhihu-cli`. Verified on 2026-12-19: skill 0.8.1, CLI 0.8.0, command
 * `zhihu-cli`. `zhihu-cli version` prints JSON `{"version":"0.8.0",...}`.
 * `--version` is rejected.
 *
 * `zhihu-cli login` prints an authorize URL and a user code on stderr, then
 * waits up to 10 minutes. The credential it stores is an Access Secret
 * (Bearer), not a browser cookie. `auth status --verify` is the signed-in
 * check: signed out, it exits 3. A machine with no system keychain cannot
 * run `login`; the official fallback is `ZHIHU_ACCESS_SECRET`.
 *
 * Platforms: darwin-arm64, darwin-amd64, windows-amd64, linux-amd64,
 * linux-arm64. Windows ARM64 is not in the official list.
 */
export const ZHIHU_CONNECTOR: CapabilityPackConnector = {
  key: "zhihu-cli",
  npmPackage: "zhihu-cli",
  lockedVersion: "0.8.0",
  detectBin: "zhihu-cli",
  detectArgs: ["version"],
  minVersion: "0.8.0",
  loginCheckArgs: ["auth", "status", "--verify"],
  loginArgs: ["login"],
  loginMode: "device_code",
  source: "npm",
  registryUrl: null,
};

export const ZHIHU_PACK_SLUG = "zhihu";

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

export function resolveZhihuCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of ZHIHU_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: ZHIHU_PACK_SLUG,
      displayName: "知乎",
      summary:
        "知乎数据开放平台官方 CLI 与 Skill。安装走官方 setup，网页授权写入 Access Secret，凭证留在本机。",
      skills,
      connectors: [ZHIHU_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeZhihuSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveZhihuCapabilityPack(registry);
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
