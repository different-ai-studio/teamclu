import { CANVA_MCP_SERVER, CANVA_PACK_SLUG, ensureCanvaMcpCatalog } from "@/lib/capability-packs/canva";
import { ensureLinearMcpCatalog, LINEAR_MCP_SERVER, LINEAR_PACK_SLUG } from "@/lib/capability-packs/linear";
import { ensureNotionMcpCatalog, NOTION_MCP_SERVER, NOTION_PACK_SLUG } from "@/lib/capability-packs/notion";
import type { RemoteMcpCatalog, RemoteMcpServer } from "@/lib/capability-packs/remote-mcp";

const PACKS = {
  [NOTION_PACK_SLUG]: { servers: [NOTION_MCP_SERVER], ensure: ensureNotionMcpCatalog },
  [LINEAR_PACK_SLUG]: { servers: [LINEAR_MCP_SERVER], ensure: ensureLinearMcpCatalog },
  [CANVA_PACK_SLUG]: { servers: [CANVA_MCP_SERVER], ensure: ensureCanvaMcpCatalog },
} as const;

export function remoteMcpPackServers(slug: string): readonly RemoteMcpServer[] | null {
  return PACKS[slug as keyof typeof PACKS]?.servers ?? null;
}

export async function ensureRemoteMcpPackCatalog(
  slug: string,
  catalog: RemoteMcpCatalog,
): Promise<string[] | null> {
  const pack = PACKS[slug as keyof typeof PACKS];
  return pack ? pack.ensure(catalog) : null;
}
