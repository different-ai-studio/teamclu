import { describe, expect, test } from "vitest";
import { ensureOpsMcpCatalog, OPS_MCP_SERVERS, resolveOpsMcpCapabilityPack } from "./ops-mcp";

describe("ops mcp capability pack", () => {
  test("is a remote pack with no CLI and no registry skills", () => {
    const resolved = resolveOpsMcpCapabilityPack([]);
    expect(resolved.pack.slug).toBe("ops-mcp");
    expect(resolved.pack.skills).toEqual([]);
    expect(resolved.pack.connectors).toEqual([]);
    expect(resolved.missingSkillSlugs).toEqual([]);
    expect(OPS_MCP_SERVERS.map((server) => server.url)).toEqual([
      "https://ops-mcp.teamclu.cn/mcp",
      "https://ops-mcp.dev.teamclu.cn/mcp",
    ]);
  });

  test("creates only the servers the team does not already have", async () => {
    const created: string[] = [];
    const names = await ensureOpsMcpCatalog({
      list: async () => [{ name: "ops-mcp" }],
      create: async (input) => {
        created.push(input.name ?? "");
      },
    });
    expect(created).toEqual(["ops-mcp-dev"]);
    expect(names).toEqual(["ops-mcp", "ops-mcp-dev"]);
  });

  test("treats a concurrent create as the server already being there", async () => {
    const names = await ensureOpsMcpCatalog({
      list: async () => [],
      create: async () => {
        const err = new Error("exists");
        (err as Error & { status: number }).status = 409;
        throw err;
      },
    });
    expect(names).toEqual(["ops-mcp", "ops-mcp-dev"]);
  });
});
