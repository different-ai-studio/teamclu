import type { CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { TeamMcpServerWrite } from "@/lib/backend/cloud-api/team-mcp";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";

/**
 * Official local MCP from https://jianying.com/jianying-pc-mcp.md
 * (published with the 2026-12-17 desktop MCP release).
 *
 * `@capcut/jianying-mcp` was 0.8.118 on 2026-12-19. The guide for other
 * agents registers `@latest` from registry.npmjs.org; the package checks
 * that dist-tag itself. The catalog stores the guide's macOS argv
 * (`npx` plus those args). amuxd resolves `npx` on Windows, so the
 * guide's `cmd.exe /d /c` wrapper is not stored.
 *
 * The package declares `"os": ["darwin", "win32"]` and
 * `"cpu": ["arm64", "x64"]`. Linux is not an install target.
 *
 * Sign-in stays in the 剪映 desktop app. The package readme says account
 * login, entitlements, and system permission follow the client, and the
 * bin exposes no login command.
 *
 * The companion skill is `jianying-create`, shipped as
 * `jianying-create-skill.zip`. Neither the guide nor the npm package
 * publishes a URL for that zip, so this pack does not download it. The
 * slug is pinned only when the team registry already has it.
 */
export const JIANYING_SKILL_SLUGS = ["jianying-create"] as const;

export const JIANYING_MCP_SERVER = {
  name: "jianying",
  command: "npx",
  args: ["-y", "--registry=https://registry.npmjs.org/", "@capcut/jianying-mcp@latest"],
  description: "本机剪映，stdio",
} as const;

export const JIANYING_PACK_SLUG = "jianying";

export type JianyingOs = "mac" | "windows" | "other";

/** The official package runs on macOS and Windows only. */
export function jianyingInstallAllowed(os: JianyingOs): boolean {
  return os === "mac" || os === "windows";
}

export function resolveJianyingCapabilityPack(
  registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of JIANYING_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: JIANYING_PACK_SLUG,
      displayName: "剪映",
      summary: "剪映官方本地 MCP。安装后本机 Agent 通过 stdio 连接剪映，登录在剪映客户端里完成。支持 macOS 与 Windows。",
      skills,
      connectors: [],
    },
    missingSkillSlugs,
  };
}

export function mergeJianyingSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveJianyingCapabilityPack(registry);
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

export interface JianyingMcpCatalog {
  list(): Promise<readonly { name: string }[]>;
  create(input: TeamMcpServerWrite): Promise<unknown>;
}

function isAlreadyThere(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = "status" in err ? err.status : undefined;
  const code = "code" in err ? err.code : undefined;
  return status === 409 || code === "conflict";
}

/**
 * Makes sure the official local server is in the team MCP catalog.
 * Returns its name so the caller can install it for this member.
 * A server that is already in the catalog is left as it is.
 */
export async function ensureJianyingMcpCatalog(catalog: JianyingMcpCatalog): Promise<string[]> {
  const existing = new Set((await catalog.list()).map((server) => server.name));
  if (!existing.has(JIANYING_MCP_SERVER.name)) {
    try {
      await catalog.create({
        name: JIANYING_MCP_SERVER.name,
        transport: "local",
        command: JIANYING_MCP_SERVER.command,
        args: [...JIANYING_MCP_SERVER.args],
        description: JIANYING_MCP_SERVER.description,
      });
    } catch (err) {
      if (!isAlreadyThere(err)) throw err;
    }
  }
  return [JIANYING_MCP_SERVER.name];
}
