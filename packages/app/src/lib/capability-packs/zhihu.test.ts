import { describe, expect, test } from "vitest";
import { extractDeviceCode, verificationQrUrl } from "./login";
import { ZHIHU_CONNECTOR, ZHIHU_SKILL_ZIP_URL, resolveZhihuCapabilityPack } from "./zhihu";

const loginOutput = [
  "请打开授权网址：https://developer.zhihu.com/cli/authorize?user_code=VXQR3-4G62L",
  "用户码：VXQR3-4G62L",
  "等待网页确认，请保留当前登录进程；Ctrl-C可取消。",
].join("\n");

describe("zhihu capability pack", () => {
  test("pins the official skill when the registry has it", () => {
    const resolved = resolveZhihuCapabilityPack([{ slug: "zhihu", latestVersion: 2 }]);
    expect(resolved.pack.displayName).toBe("知乎");
    expect(resolved.pack.skills).toEqual([{ slug: "zhihu", version: 2 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "zhihu-cli",
      detectBin: "zhihu-cli",
      detectArgs: ["version"],
      loginArgs: ["login"],
      loginCheckArgs: ["auth", "status", "--verify"],
      loginMode: "device_code",
      lockedVersion: "0.8.0",
    });
    expect(ZHIHU_CONNECTOR.loginMode).toBe("device_code");
    expect(ZHIHU_SKILL_ZIP_URL).toBe(
      "https://developer-cdn.zhihu.com/zhihu-cli/releases/stable/skill/zhihu-cli-skill.zip",
    );
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveZhihuCapabilityPack([]).missingSkillSlugs).toEqual(["zhihu"]);
    expect(resolveZhihuCapabilityPack([]).pack.connectors).toEqual([ZHIHU_CONNECTOR]);
  });

  test("login output is a device-code URL and a hyphenated user code", () => {
    expect(verificationQrUrl(loginOutput)).toBe(
      "https://developer.zhihu.com/cli/authorize?user_code=VXQR3-4G62L",
    );
    expect(extractDeviceCode(loginOutput)).toBe("VXQR3-4G62L");
  });
});
