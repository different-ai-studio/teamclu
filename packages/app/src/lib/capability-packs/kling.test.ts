import { describe, expect, test } from "vitest";
import { resolveKlingCapabilityPack } from "./kling";

describe("kling capability pack", () => {
  test("locks the China plugin and browser login", () => {
    const resolved = resolveKlingCapabilityPack([{ slug: "kling-ai-plugin", latestVersion: 2 }]);
    expect(resolved.pack.displayName).toBe("可灵");
    expect(resolved.pack.skills).toEqual([{ slug: "kling-ai-plugin", version: 2 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "kling-plugin",
      npmPackage: "@klingai/plugin-cn",
      detectBin: "kling-plugin",
      lockedVersion: "1.3.8",
      minVersion: "1.3.5",
      loginArgs: ["login"],
      loginCheckArgs: ["who_am_i"],
      loginMode: "browser",
      registryUrl: "https://registry.npmjs.org",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveKlingCapabilityPack([]).missingSkillSlugs).toEqual(["kling-ai-plugin"]);
    expect(resolveKlingCapabilityPack([]).pack.connectors).toHaveLength(1);
  });
});
