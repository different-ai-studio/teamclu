import type { CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";
import {
  ensureRemoteMcpCatalog,
  type RemoteMcpCatalog,
  type RemoteMcpServer,
} from "@/lib/capability-packs/remote-mcp";

/**
 * Official hosted Linear MCP. Streamable HTTP at
 * `https://mcp.linear.app/mcp`, OAuth 2.1 with dynamic client registration.
 * The read-only URL `https://mcp.linear.app/mcp/readonly` is optional; this
 * pack uses the default read-write endpoint. Members can still choose
 * read-only access on Linear's consent screen.
 */
export const LINEAR_MCP_SERVER: RemoteMcpServer = {
  name: "linear",
  url: "https://mcp.linear.app/mcp",
  description: "Linear 官方远程 MCP，OAuth 2.1",
};

export const LINEAR_PACK_SLUG = "linear";

export function resolveLinearCapabilityPack(
  _registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } {
  return {
    pack: {
      slug: LINEAR_PACK_SLUG,
      displayName: "Linear",
      summary: "Linear 官方远程 MCP。安装后本机 Agent 通过 Streamable HTTP 连接，登录走 Linear 浏览器 OAuth。",
      skills: [],
      connectors: [],
    },
    missingSkillSlugs: [],
  };
}

/** No registry skills. Present so the shared pin helper can treat this pack like the others. */
export function mergeLinearSkillPins(): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  return { skills: [], missingFromRegistry: [], unpinnedSlugs: [] };
}

export async function ensureLinearMcpCatalog(catalog: RemoteMcpCatalog): Promise<string[]> {
  return ensureRemoteMcpCatalog(catalog, [LINEAR_MCP_SERVER]);
}
