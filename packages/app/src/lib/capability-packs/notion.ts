import type { CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";
import {
  ensureRemoteMcpCatalog,
  type RemoteMcpCatalog,
  type RemoteMcpServer,
} from "@/lib/capability-packs/remote-mcp";

/**
 * Official hosted Notion MCP. Streamable HTTP at
 * `https://mcp.notion.com/mcp`, browser OAuth with PKCE. The local
 * `@notionhq/notion-mcp-server` package is no longer maintained.
 *
 * Sign-in is Notion's own OAuth. The pi MCP client stores the tokens on
 * this machine. TeamClu does not keep that login in the team catalog.
 */
export const NOTION_MCP_SERVER: RemoteMcpServer = {
  name: "notion",
  url: "https://mcp.notion.com/mcp",
  description: "Notion 官方远程 MCP，浏览器 OAuth",
};

export const NOTION_PACK_SLUG = "notion";

export function resolveNotionCapabilityPack(
  _registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } {
  return {
    pack: {
      slug: NOTION_PACK_SLUG,
      displayName: "Notion",
      summary: "Notion 官方远程 MCP。安装后本机 Agent 通过 Streamable HTTP 连接，登录走 Notion 浏览器 OAuth。",
      skills: [],
      connectors: [],
    },
    missingSkillSlugs: [],
  };
}

/** No registry skills. Present so the shared pin helper can treat this pack like the others. */
export function mergeNotionSkillPins(): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  return { skills: [], missingFromRegistry: [], unpinnedSlugs: [] };
}

export async function ensureNotionMcpCatalog(catalog: RemoteMcpCatalog): Promise<string[]> {
  return ensureRemoteMcpCatalog(catalog, [NOTION_MCP_SERVER]);
}
