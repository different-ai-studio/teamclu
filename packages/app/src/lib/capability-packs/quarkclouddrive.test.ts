import { describe, expect, test } from "vitest";
import {
  quarkDriveInstallAllowed,
  resolveQuarkCapabilityPack,
} from "./quarkclouddrive";

describe("quark drive capability pack", () => {
  test("pins the official skill and the browser OAuth login", () => {
    const resolved = resolveQuarkCapabilityPack([{ slug: "quarkclouddrive", latestVersion: 2 }]);
    expect(resolved.pack.displayName).toBe("夸克网盘");
    expect(resolved.pack.skills).toEqual([{ slug: "quarkclouddrive", version: 2 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "quarkclouddrive",
      detectBin: "quarkclouddrive",
      detectArgs: ["--version"],
      loginArgs: ["login"],
      loginCheckArgs: ["get-user-info"],
      loginMode: "browser",
      lockedVersion: "1.0.26",
      minVersion: "1.0.26",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
    expect(quarkDriveInstallAllowed("mac")).toBe(true);
    expect(quarkDriveInstallAllowed("other")).toBe(true);
    expect(quarkDriveInstallAllowed("windows")).toBe(false);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveQuarkCapabilityPack([]).missingSkillSlugs).toEqual(["quarkclouddrive"]);
  });
});
