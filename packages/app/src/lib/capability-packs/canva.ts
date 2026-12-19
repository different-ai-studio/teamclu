import type { CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";
import {
  ensureRemoteMcpCatalog,
  type RemoteMcpCatalog,
  type RemoteMcpServer,
} from "@/lib/capability-packs/remote-mcp";

/**
 * Official hosted Canva MCP for assistants. The MCP registry and the live
 * server both publish `https://mcp.canva.com/mcp` (Streamable HTTP, OAuth
 * with dynamic client registration).
 *
 * `https://api.canva.com/connect/v1/mcp` is the developer-portal endpoint
 * and needs a Canva app client id and secret. This pack is the assistant
 * connector, so it uses the public MCP host.
 */
export const CANVA_MCP_SERVER: RemoteMcpServer = {
  name: "canva",
  url: "https://mcp.canva.com/mcp",
  description: "Canva 官方远程 MCP，浏览器 OAuth",
};

export const CANVA_PACK_SLUG = "canva";

export function resolveCanvaCapabilityPack(
  _registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } {
  return {
    pack: {
      slug: CANVA_PACK_SLUG,
      displayName: "Canva",
      summary: "Canva 官方远程 MCP。安装后本机 Agent 通过 Streamable HTTP 连接，登录走 Canva 浏览器 OAuth。",
      skills: [],
      connectors: [],
    },
    missingSkillSlugs: [],
  };
}

/** No registry skills. Present so the shared pin helper can treat this pack like the others. */
export function mergeCanvaSkillPins(): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  return { skills: [], missingFromRegistry: [], unpinnedSlugs: [] };
}

export async function ensureCanvaMcpCatalog(catalog: RemoteMcpCatalog): Promise<string[]> {
  return ensureRemoteMcpCatalog(catalog, [CANVA_MCP_SERVER]);
}
