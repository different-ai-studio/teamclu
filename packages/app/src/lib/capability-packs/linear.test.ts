import { describe, expect, test } from "vitest";
import { ensureLinearMcpCatalog, LINEAR_MCP_SERVER, resolveLinearCapabilityPack } from "./linear";

describe("linear capability pack", () => {
  test("is a remote pack on the official read-write endpoint", () => {
    const resolved = resolveLinearCapabilityPack([]);
    expect(resolved.pack.slug).toBe("linear");
    expect(resolved.pack.displayName).toBe("Linear");
    expect(resolved.pack.skills).toEqual([]);
    expect(resolved.pack.connectors).toEqual([]);
    expect(LINEAR_MCP_SERVER.url).toBe("https://mcp.linear.app/mcp");
  });

  test("creates the official server only when the team does not already have it", async () => {
    const created: string[] = [];
    const names = await ensureLinearMcpCatalog({
      list: async () => [],
      create: async (input) => {
        created.push(input.url ?? "");
      },
    });
    expect(created).toEqual(["https://mcp.linear.app/mcp"]);
    expect(names).toEqual(["linear"]);
  });
});
