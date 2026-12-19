import { describe, expect, test } from "vitest";
import {
  JIANYING_MCP_SERVER,
  ensureJianyingMcpCatalog,
  jianyingInstallAllowed,
  resolveJianyingCapabilityPack,
} from "./jianying";

describe("jianying capability pack", () => {
  test("is a local MCP pack with no CLI, on macOS and Windows", () => {
    const resolved = resolveJianyingCapabilityPack([]);
    expect(resolved.pack.displayName).toBe("剪映");
    expect(resolved.pack.connectors).toEqual([]);
    expect(resolved.missingSkillSlugs).toEqual(["jianying-create"]);
    expect(JIANYING_MCP_SERVER).toMatchObject({
      name: "jianying",
      command: "npx",
      args: ["-y", "--registry=https://registry.npmjs.org/", "@capcut/jianying-mcp@latest"],
    });
    expect(jianyingInstallAllowed("mac")).toBe(true);
    expect(jianyingInstallAllowed("windows")).toBe(true);
    expect(jianyingInstallAllowed("other")).toBe(false);
  });

  test("pins jianying-create when the registry has it", () => {
    const resolved = resolveJianyingCapabilityPack([{ slug: "jianying-create", latestVersion: 4 }]);
    expect(resolved.pack.skills).toEqual([{ slug: "jianying-create", version: 4 }]);
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("creates the local server only when the team does not already have it", async () => {
    const created: { name?: string; transport?: string; command?: string | null; args?: string[] | null }[] = [];
    const names = await ensureJianyingMcpCatalog({
      list: async () => [],
      create: async (input) => {
        created.push(input);
      },
    });
    expect(names).toEqual(["jianying"]);
    expect(created).toEqual([
      {
        name: "jianying",
        transport: "local",
        command: "npx",
        args: ["-y", "--registry=https://registry.npmjs.org/", "@capcut/jianying-mcp@latest"],
        description: "本机剪映，stdio",
      },
    ]);
    const again = await ensureJianyingMcpCatalog({
      list: async () => [{ name: "jianying" }],
      create: async () => {
        throw new Error("should not create");
      },
    });
    expect(again).toEqual(["jianying"]);
  });

  test("treats a concurrent create as the server already being there", async () => {
    const names = await ensureJianyingMcpCatalog({
      list: async () => [],
      create: async () => {
        const err = new Error("exists");
        (err as Error & { status: number }).status = 409;
        throw err;
      },
    });
    expect(names).toEqual(["jianying"]);
  });
});
