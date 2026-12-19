import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill from https://github.com/baidu-netdisk/bdpan-storage.
 * Install is `npx skills add https://github.com/baidu-netdisk/bdpan-storage/skills --skill baidu-drive`.
 * The daemon adds `-g -y` so the copy lands in ~/.agents/skills/baidu-drive
 * without a prompt. A pack only pins the slug once the team registry has it.
 */
export const BAIDU_DRIVE_SKILL_SLUGS = ["baidu-drive"] as const;

/** Skill VERSION file. CLI 3.9.0 is the floor this skill documents. */
export const BAIDU_DRIVE_SKILL_VERSION = "v1.7.8";

/**
 * Not an npm package. The daemon installs the official skill, then runs
 * `scripts/install.sh --yes`, which places `bdpan` in ~/.local/bin.
 * Verified on 2026-12-19: installer 3.8.4 fetched CLI 3.9.0.
 *
 * Active login is the skill's login.sh. That script calls
 * `bdpan login --json --no-check-update --skill-name baidu-drive
 * --skill-version <VERSION> --auth-flow cli`, and adds `--auth-confirmed`
 * only after the member accepts the security notice. The CLI then prints
 * an authorization URL and exits. It does not wait or poll.
 *
 * `bdpan whoami --json` is the signed-in check. Signed out, it exits 0 and
 * prints `"authenticated": false` and `"has_valid_token": false`.
 *
 * File operations stay under `/apps/bdpan/`. macOS, Linux, and Windows WSL
 * are supported. Native Windows is not.
 */
export const BAIDU_DRIVE_CONNECTOR: CapabilityPackConnector = {
  key: "bdpan",
  npmPackage: "bdpan",
  lockedVersion: "3.9.0",
  detectBin: "bdpan",
  detectArgs: ["version", "--no-check-update"],
  minVersion: "3.9.0",
  loginCheckArgs: [
    "whoami",
    "--json",
    "--no-check-update",
    "--auth-flow",
    "cli",
    "--skill-name",
    "baidu-drive",
    "--skill-version",
    BAIDU_DRIVE_SKILL_VERSION,
  ],
  loginArgs: [
    "login",
    "--json",
    "--no-check-update",
    "--skill-name",
    "baidu-drive",
    "--skill-version",
    BAIDU_DRIVE_SKILL_VERSION,
    "--auth-flow",
    "cli",
  ],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const BAIDU_DRIVE_PACK_SLUG = "baidu-drive";

export const BAIDU_DRIVE_SKILL_SOURCE = "https://github.com/baidu-netdisk/bdpan-storage/skills";

export type BaiduDriveOs = "mac" | "windows" | "other";

/** Native Windows is unsupported. `other` is Linux, including Windows WSL. */
export function baiduDriveInstallAllowed(os: BaiduDriveOs): boolean {
  return os !== "windows";
}

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

function isBaiduConnector(connector: CapabilityPackConnector): boolean {
  return connector.key === "bdpan" || connector.detectBin === "bdpan";
}

/** Login JSON status from login.sh / `bdpan login`. */
export function baiduLoginStatus(
  output: string,
): "confirmation_required" | "authorization_required" | "authenticated" | null {
  const compact = output.replace(/\s+/g, "");
  if (compact.includes('"status":"authenticated"') && /"code":0/.test(compact)) return "authenticated";
  if (compact.includes('"status":"confirmation_required"')) return "confirmation_required";
  if (compact.includes('"status":"authorization_required"')) return "authorization_required";
  return null;
}

function withAuthConfirmed(args: readonly string[]): string[] {
  return args.includes("--auth-confirmed") ? [...args] : [...args, "--auth-confirmed"];
}

/**
 * The next login command after `bdpan login` exits.
 *
 * confirmation_required waits for the security notice, then reruns with
 * `--auth-confirmed`. authorization_required waits until the member has
 * finished in the browser, then reruns the same confirmed login so the CLI
 * can claim the credential. whoami does not claim a pending key.
 */
export function nextBaiduLogin(
  connector: CapabilityPackConnector,
  output: string,
  exitCode: number | null,
): CapabilityPackConnector | null {
  if (!isBaiduConnector(connector) || exitCode === null) return null;
  const status = baiduLoginStatus(output);
  if (status === "confirmation_required") {
    if (connector.loginArgs.includes("--auth-confirmed")) return null;
    return { ...connector, loginArgs: withAuthConfirmed(connector.loginArgs), loginMode: "browser" };
  }
  if (status === "authorization_required") {
    return { ...connector, loginArgs: withAuthConfirmed(connector.loginArgs), loginMode: "browser" };
  }
  return null;
}

export function resolveBaiduDriveCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of BAIDU_DRIVE_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: BAIDU_DRIVE_PACK_SLUG,
      displayName: "百度网盘",
      summary:
        "百度网盘官方 Skill baidu-drive 与 CLI bdpan。浏览器 OAuth 登录，文件操作限制在 /apps/bdpan/。支持 macOS、Linux 和 Windows WSL。",
      skills,
      connectors: [BAIDU_DRIVE_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeBaiduDriveSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveBaiduDriveCapabilityPack(registry);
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
