import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";

/**
 * Official skill the installer writes to ~/.dreamina_cli/dreamina/SKILL.md.
 * Frontmatter name is `dreamina-cli`. A pack only pins it once the team
 * registry has that slug. The daemon also copies the file into
 * ~/.agents/skills/dreamina-cli so the local agent can see it.
 */
export const JIMENG_SKILL_SLUGS = ["dreamina-cli"] as const;

/**
 * Not an npm package. The daemon runs `https://jimeng.jianying.com/cli`
 * when the connector key is `dreamina`. Verified against that script and
 * the Linux binary it publishes: version JSON `1.4.22` (version.json
 * release_date 2026-10-28), command `dreamina`, skill path above.
 *
 * `dreamina login --headless` prints a verification URL, user code, and
 * device code, then exits. `dreamina login checklogin --device_code=… --poll=30`
 * is the official follow-up. `dreamina user_credit` is the signed-in check:
 * signed out, it exits 1 and prints `未检测到有效登录态`.
 *
 * macOS and Linux install to ~/.local/bin/dreamina. Windows is the same
 * bash script under Git Bash, and the binary lands at ~/bin/dreamina.exe.
 */
export const JIMENG_CONNECTOR: CapabilityPackConnector = {
  key: "dreamina",
  npmPackage: "dreamina",
  lockedVersion: "1.4.22",
  detectBin: "dreamina",
  detectArgs: ["--version"],
  minVersion: "1.4.22",
  loginCheckArgs: ["user_credit"],
  loginArgs: ["login", "--headless"],
  loginMode: "device_code",
  source: "npm",
  registryUrl: null,
};

export const JIMENG_PACK_SLUG = "jimeng";

/** Official example: wait up to 30 seconds after the member has authorized. */
export const JIMENG_CHECKLOGIN_POLL_SECONDS = "30";

const FIELD_RE = /^(verification_uri|user_code|device_code):\s*(\S+)\s*$/gm;
const CODE_RE = /^[A-Za-z0-9]{16,128}$/;

export interface DreaminaHeadlessLogin {
  verificationUri: string;
  userCode: string;
  deviceCode: string;
}

export interface RegistrySkillVersion {
  slug: string;
  latestVersion: number | null;
}

function isJimengConnector(connector: CapabilityPackConnector): boolean {
  return connector.key === "dreamina" || connector.detectBin === "dreamina";
}

/** The three fields `dreamina login --headless` prints, or null when the text is not that step. */
export function dreaminaHeadlessLogin(output: string): DreaminaHeadlessLogin | null {
  const fields = new Map<string, string>();
  for (const match of output.matchAll(FIELD_RE)) {
    const key = match[1];
    const value = match[2];
    if (!key || !value || fields.has(key)) continue;
    fields.set(key, value);
  }
  const verificationUri = fields.get("verification_uri");
  const userCode = fields.get("user_code");
  const deviceCode = fields.get("device_code");
  if (!verificationUri || !userCode || !deviceCode) return null;
  if (!verificationUri.startsWith("https://")) return null;
  if (!CODE_RE.test(userCode) || !CODE_RE.test(deviceCode)) return null;
  return { verificationUri, userCode, deviceCode };
}

/** The user code to show under the QR. Null when this output is not a headless login. */
export function dreaminaUserCode(output: string): string | null {
  return dreaminaHeadlessLogin(output)?.userCode ?? null;
}

/**
 * The command to run after `login --headless` prints a device code.
 *
 * Returns null when this is not 即梦, the command failed, or the CLI did
 * not print a device code (an existing login exits without one). The panel
 * keeps the headless output on screen until the member confirms, then runs
 * `login checklogin`.
 */
export function nextJimengLogin(
  connector: CapabilityPackConnector,
  output: string,
  exitCode: number | null,
): CapabilityPackConnector | null {
  if (!isJimengConnector(connector) || exitCode !== 0) return null;
  if (!connector.loginArgs.includes("--headless")) return null;
  const material = dreaminaHeadlessLogin(output);
  if (!material) return null;
  return {
    ...connector,
    loginArgs: [
      "login",
      "checklogin",
      `--device_code=${material.deviceCode}`,
      `--poll=${JIMENG_CHECKLOGIN_POLL_SECONDS}`,
    ],
    loginMode: "device_code",
  };
}

export function resolveJimengCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of JIMENG_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: JIMENG_PACK_SLUG,
      displayName: "即梦",
      summary: "即梦官方命令行 dreamina。安装走官方脚本，浏览器设备码登录，凭证留在本机。",
      skills,
      connectors: [JIMENG_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeJimengSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveJimengCapabilityPack(registry);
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
