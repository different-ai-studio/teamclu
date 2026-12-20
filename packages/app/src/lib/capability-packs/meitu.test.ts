import { describe, expect, test } from "vitest";
import { resolveMeituCapabilityPack } from "./meitu";

describe("meitu capability pack", () => {
  test("locks meitu-cli and starts a browser login that prints a URL", () => {
    const resolved = resolveMeituCapabilityPack([{ slug: "meituhub-skills", latestVersion: 1 }]);
    expect(resolved.pack.displayName).toBe("美图");
    expect(resolved.pack.skills).toEqual([{ slug: "meituhub-skills", version: 1 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "meitu",
      npmPackage: "meitu-cli",
      detectBin: "meitu",
      lockedVersion: "2.1.45",
      loginArgs: ["auth", "login", "--json", "--no-open-browser"],
      loginCheckArgs: ["auth", "verify", "--json"],
      loginMode: "device_code",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveMeituCapabilityPack([]).missingSkillSlugs).toEqual(["meituhub-skills"]);
  });
});
