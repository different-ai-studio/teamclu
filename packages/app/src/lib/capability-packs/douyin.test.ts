import { describe, expect, test } from "vitest";
import { DOUYIN_CONNECTOR, douyinAuthStatus, nextDouyinLogin, resolveDouyinCapabilityPack } from "./douyin";

const pending = JSON.stringify({
  data: { status: "pending", qr_image_path: "/tmp/douyin-qr.png", expires_at: 1 },
});

describe("douyin capability pack", () => {
  test("pins the official skill when the registry has it", () => {
    const resolved = resolveDouyinCapabilityPack([{ slug: "douyin-open-cli", latestVersion: 3 }]);
    expect(resolved.pack.skills).toEqual([{ slug: "douyin-open-cli", version: 3 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "douyin-open-cli",
      loginArgs: ["auth", "login", "--begin"],
      loginMode: "browser",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("a pending QR asks for complete, and a ticket does not", () => {
    expect(douyinAuthStatus(pending)).toBe("pending");
    const complete = nextDouyinLogin(DOUYIN_CONNECTOR, pending, 0);
    expect(complete?.loginArgs).toEqual(["auth", "login", "--complete"]);
    expect(nextDouyinLogin(complete ?? DOUYIN_CONNECTOR, pending, 0)?.loginArgs).toEqual([
      "auth",
      "login",
      "--complete",
    ]);
    expect(nextDouyinLogin(DOUYIN_CONNECTOR, '{"data":{"status":"success"}}', 0)).toBeNull();
    expect(nextDouyinLogin(DOUYIN_CONNECTOR, pending, 1)).toBeNull();
    expect(nextDouyinLogin({ ...DOUYIN_CONNECTOR, key: "other", detectBin: "other" }, pending, 0)).toBeNull();
  });
});
