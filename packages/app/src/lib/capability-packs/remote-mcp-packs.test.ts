import { describe, expect, test } from "vitest";
import { ensureRemoteMcpPackCatalog, remoteMcpPackServers } from "./remote-mcp-packs";

describe("overseas remote MCP packs", () => {
  test("lists the official endpoints and ignores other slugs", () => {
    expect(remoteMcpPackServers("notion")?.[0]?.url).toBe("https://mcp.notion.com/mcp");
    expect(remoteMcpPackServers("linear")?.[0]?.url).toBe("https://mcp.linear.app/mcp");
    expect(remoteMcpPackServers("canva")?.[0]?.url).toBe("https://mcp.canva.com/mcp");
    expect(remoteMcpPackServers("ops-mcp")).toBeNull();
    expect(remoteMcpPackServers("elevenlabs")).toBeNull();
  });

  test("ensure is a no-op for a slug that is not a remote overseas pack", async () => {
    const names = await ensureRemoteMcpPackCatalog("feishu", {
      list: async () => [],
      create: async () => {
        throw new Error("should not create");
      },
    });
    expect(names).toBeNull();
  });
});
