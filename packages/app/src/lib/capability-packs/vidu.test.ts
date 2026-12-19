import { describe, expect, test } from "vitest";
import { resolveViduCapabilityPack } from "./vidu";

describe("vidu capability pack", () => {
  test("locks vidu-cli and checks VIDU_TOKEN with quota credit", () => {
    const resolved = resolveViduCapabilityPack([{ slug: "vidu-skills", latestVersion: 3 }]);
    expect(resolved.pack.displayName).toBe("Vidu");
    expect(resolved.pack.skills).toEqual([{ slug: "vidu-skills", version: 3 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "vidu-cli",
      npmPackage: "vidu-cli",
      detectBin: "vidu-cli",
      lockedVersion: "0.2.48",
      minVersion: "0.2.36",
      loginArgs: [],
      loginCheckArgs: ["quota", "credit"],
      loginMode: "token",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveViduCapabilityPack([]).missingSkillSlugs).toEqual(["vidu-skills"]);
  });
});
