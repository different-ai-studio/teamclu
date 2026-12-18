import type { CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { TeamMcpServerWrite } from "@/lib/backend/cloud-api/team-mcp";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";

/**
 * Official remote MCP endpoints. These are not npm CLIs: installing the pack
 * adds both servers to the team catalog and installs them for this member.
 * Sign-in is the server's own WeCom login. TeamClu does not store it.
 */
export const OPS_MCP_SERVERS = [
  {
    name: "ops-mcp",
    url: "https://ops-mcp.teamclu.cn/mcp",
    description: "杭州生产，只读",
  },
  {
    name: "ops-mcp-dev",
    url: "https://ops-mcp.dev.teamclu.cn/mcp",
    description: "杭州开发，只读",
  },
] as const;

export const OPS_MCP_PACK_SLUG = "ops-mcp";

export function resolveOpsMcpCapabilityPack(
  _registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } {
  return {
    pack: {
      slug: OPS_MCP_PACK_SLUG,
      displayName: "Ops MCP",
      summary: "只读查询杭州 Dev 和 Prod。安装后本机 Agent 接上生产与开发两个远程 MCP，登录用企业微信。",
      skills: [],
      connectors: [],
    },
    missingSkillSlugs: [],
  };
}

/** No registry skills. Present so the shared pin helper can treat this pack like the others. */
export function mergeOpsMcpSkillPins(): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  return { skills: [], missingFromRegistry: [], unpinnedSlugs: [] };
}

export interface OpsMcpCatalog {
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
 * Makes sure both official servers are in the team MCP catalog.
 * Returns their names so the caller can install them for this member.
 * A name that is already in the catalog is left as it is.
 */
export async function ensureOpsMcpCatalog(catalog: OpsMcpCatalog): Promise<string[]> {
  const existing = new Set((await catalog.list()).map((server) => server.name));
  for (const server of OPS_MCP_SERVERS) {
    if (existing.has(server.name)) continue;
    try {
      await catalog.create({
        name: server.name,
        transport: "remote",
        url: server.url,
        description: server.description,
      });
    } catch (err) {
      if (!isAlreadyThere(err)) throw err;
    }
  }
  return OPS_MCP_SERVERS.map((server) => server.name);
}
