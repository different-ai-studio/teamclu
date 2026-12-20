import { describe, expect, test } from "vitest";
import { resolveMinimaxCapabilityPack } from "./minimax";

describe("minimax capability pack", () => {
  test("locks mmx-cli and checks sign-in with a token", () => {
    const resolved = resolveMinimaxCapabilityPack([{ slug: "mmx-cli", latestVersion: 1 }]);
    expect(resolved.pack.displayName).toBe("MiniMax / 海螺");
    expect(resolved.pack.skills).toEqual([{ slug: "mmx-cli", version: 1 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "mmx",
      npmPackage: "mmx-cli",
      detectBin: "mmx",
      lockedVersion: "1.0.31",
      loginArgs: [],
      loginCheckArgs: ["auth", "status"],
      loginMode: "token",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveMinimaxCapabilityPack([]).missingSkillSlugs).toEqual(["mmx-cli"]);
  });
});
