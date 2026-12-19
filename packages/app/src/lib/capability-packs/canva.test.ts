import { describe, expect, test } from "vitest";
import { CANVA_MCP_SERVER, ensureCanvaMcpCatalog, resolveCanvaCapabilityPack } from "./canva";

describe("canva capability pack", () => {
  test("uses the public assistant MCP host, not the developer-portal endpoint", () => {
    const resolved = resolveCanvaCapabilityPack([]);
    expect(resolved.pack.slug).toBe("canva");
    expect(resolved.pack.displayName).toBe("Canva");
    expect(resolved.pack.connectors).toEqual([]);
    expect(CANVA_MCP_SERVER.url).toBe("https://mcp.canva.com/mcp");
    expect(CANVA_MCP_SERVER.url).not.toContain("api.canva.com");
  });

  test("creates the official server only when the team does not already have it", async () => {
    const created: { transport?: string; url?: string | null }[] = [];
    const names = await ensureCanvaMcpCatalog({
      list: async () => [],
      create: async (input) => {
        created.push(input);
      },
    });
    expect(names).toEqual(["canva"]);
    expect(created[0]).toMatchObject({
      transport: "remote",
      url: "https://mcp.canva.com/mcp",
    });
  });
});
