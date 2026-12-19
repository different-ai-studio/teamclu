import type { TeamMcpServerWrite } from "@/lib/backend/cloud-api/team-mcp";

export interface RemoteMcpServer {
  name: string;
  url: string;
  description: string;
}

export interface RemoteMcpCatalog {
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
 * Makes sure each official remote server is in the team MCP catalog.
 * Returns their names so the caller can install them for this member.
 * A name that is already in the catalog is left as it is.
 */
export async function ensureRemoteMcpCatalog(
  catalog: RemoteMcpCatalog,
  servers: readonly RemoteMcpServer[],
): Promise<string[]> {
  const existing = new Set((await catalog.list()).map((server) => server.name));
  for (const server of servers) {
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
  return servers.map((server) => server.name);
}
