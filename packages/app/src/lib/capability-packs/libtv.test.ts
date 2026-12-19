import { describe, expect, test } from "vitest";
import { libtvInstallAllowed, resolveLibtvCapabilityPack } from "./libtv";

describe("libtv capability pack", () => {
  test("locks the official CLI on macOS and Linux", () => {
    const resolved = resolveLibtvCapabilityPack([{ slug: "libtv-cli", latestVersion: 1 }]);
    expect(resolved.pack.displayName).toBe("LibTV");
    expect(resolved.pack.skills).toEqual([{ slug: "libtv-cli", version: 1 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "libtv",
      detectBin: "libtv",
      lockedVersion: "1.0.2",
      loginArgs: ["login", "web"],
      loginCheckArgs: ["account", "list"],
      loginMode: "browser",
    });
    expect(libtvInstallAllowed("mac")).toBe(true);
    expect(libtvInstallAllowed("other")).toBe(true);
    expect(libtvInstallAllowed("windows")).toBe(false);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveLibtvCapabilityPack([]).missingSkillSlugs).toEqual(["libtv-cli"]);
  });
});
