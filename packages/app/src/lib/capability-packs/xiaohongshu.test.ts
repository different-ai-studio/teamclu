import { describe, expect, test } from "vitest";
import { resolveXiaohongshuCapabilityPack } from "./xiaohongshu";

describe("xiaohongshu capability pack", () => {
  test("keeps the connector when the skill is not in the registry yet", () => {
    const resolved = resolveXiaohongshuCapabilityPack([]);
    expect(resolved.pack.displayName).toBe("小红书");
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "xhs",
      npmPackage: "xiaohongshu-cli",
      lockedVersion: "0.6.4",
      detectBin: "xhs",
      loginArgs: ["login", "--qrcode"],
      loginCheckArgs: ["status"],
    });
    expect(resolved.missingSkillSlugs).toEqual(["xiaohongshu-cli"]);
  });
});
