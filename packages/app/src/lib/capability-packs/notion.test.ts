import { describe, expect, test } from "vitest";
import { ensureNotionMcpCatalog, NOTION_MCP_SERVER, resolveNotionCapabilityPack } from "./notion";

describe("notion capability pack", () => {
  test("is a remote pack with no CLI and no registry skills", () => {
    const resolved = resolveNotionCapabilityPack([]);
    expect(resolved.pack.slug).toBe("notion");
    expect(resolved.pack.displayName).toBe("Notion");
    expect(resolved.pack.skills).toEqual([]);
    expect(resolved.pack.connectors).toEqual([]);
    expect(resolved.missingSkillSlugs).toEqual([]);
    expect(NOTION_MCP_SERVER.url).toBe("https://mcp.notion.com/mcp");
  });

  test("creates the official server only when the team does not already have it", async () => {
    const created: { name?: string; transport?: string; url?: string | null }[] = [];
    const names = await ensureNotionMcpCatalog({
      list: async () => [],
      create: async (input) => {
        created.push(input);
      },
    });
    expect(names).toEqual(["notion"]);
    expect(created).toEqual([
      {
        name: "notion",
        transport: "remote",
        url: "https://mcp.notion.com/mcp",
        description: NOTION_MCP_SERVER.description,
      },
    ]);
    const again = await ensureNotionMcpCatalog({
      list: async () => [{ name: "notion" }],
      create: async () => {
        throw new Error("should not create");
      },
    });
    expect(again).toEqual(["notion"]);
  });

  test("treats a concurrent create as the server already being there", async () => {
    const names = await ensureNotionMcpCatalog({
      list: async () => [],
      create: async () => {
        const err = new Error("exists");
        (err as Error & { status: number }).status = 409;
        throw err;
      },
    });
    expect(names).toEqual(["notion"]);
  });
});
