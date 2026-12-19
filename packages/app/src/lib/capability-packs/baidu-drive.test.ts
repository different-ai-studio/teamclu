import { describe, expect, test } from "vitest";
import {
  BAIDU_DRIVE_CONNECTOR,
  baiduDriveInstallAllowed,
  baiduLoginStatus,
  nextBaiduLogin,
  resolveBaiduDriveCapabilityPack,
} from "./baidu-drive";

const confirmation = JSON.stringify({
  code: 2,
  data: { status: "confirmation_required", message: "是否确认继续百度网盘授权？" },
});

const authorization = JSON.stringify({
  code: 2,
  data: {
    status: "authorization_required",
    auth_url: "https://openapi.baidu.com/oauth/2.0/authorize?example=1",
  },
});

describe("baidu drive capability pack", () => {
  test("pins the official skill and the bdpan browser login", () => {
    const resolved = resolveBaiduDriveCapabilityPack([{ slug: "baidu-drive", latestVersion: 3 }]);
    expect(resolved.pack.displayName).toBe("百度网盘");
    expect(resolved.pack.skills).toEqual([{ slug: "baidu-drive", version: 3 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "bdpan",
      detectBin: "bdpan",
      detectArgs: ["version", "--no-check-update"],
      loginCheckArgs: [
        "whoami",
        "--json",
        "--no-check-update",
        "--auth-flow",
        "cli",
        "--skill-name",
        "baidu-drive",
        "--skill-version",
        "v1.7.8",
      ],
      loginArgs: [
        "login",
        "--json",
        "--no-check-update",
        "--skill-name",
        "baidu-drive",
        "--skill-version",
        "v1.7.8",
        "--auth-flow",
        "cli",
      ],
      loginMode: "browser",
      lockedVersion: "3.9.0",
      minVersion: "3.9.0",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
    expect(baiduDriveInstallAllowed("mac")).toBe(true);
    expect(baiduDriveInstallAllowed("other")).toBe(true);
    expect(baiduDriveInstallAllowed("windows")).toBe(false);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveBaiduDriveCapabilityPack([]).missingSkillSlugs).toEqual(["baidu-drive"]);
  });

  test("login waits for the security notice, then for the browser authorization", () => {
    expect(baiduLoginStatus(confirmation)).toBe("confirmation_required");
    const confirmed = nextBaiduLogin(BAIDU_DRIVE_CONNECTOR, confirmation, 1);
    expect(confirmed?.loginArgs.at(-1)).toBe("--auth-confirmed");
    expect(nextBaiduLogin(confirmed ?? BAIDU_DRIVE_CONNECTOR, confirmation, 1)).toBeNull();

    const claim = nextBaiduLogin(confirmed ?? BAIDU_DRIVE_CONNECTOR, authorization, 1);
    expect(claim?.loginArgs).toEqual(confirmed?.loginArgs);
    expect(nextBaiduLogin(BAIDU_DRIVE_CONNECTOR, '{"code":0,"data":{"status":"authenticated"}}', 0)).toBeNull();
    expect(nextBaiduLogin({ ...BAIDU_DRIVE_CONNECTOR, key: "other", detectBin: "other" }, confirmation, 1)).toBeNull();
  });
});
