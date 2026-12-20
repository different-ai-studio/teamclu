import { describe, expect, test } from "vitest";
import { extractDeviceCode, verificationQrUrl } from "./login";
import {
  JIMENG_CONNECTOR,
  dreaminaHeadlessLogin,
  dreaminaUserCode,
  nextJimengLogin,
  resolveJimengCapabilityPack,
} from "./jimeng";

const headless = [
  "请使用浏览器完成 OAuth Device Flow 登录。",
  "verification_uri: https://jimeng.jianying.com/ai-tool/cli-auth?qr_source_aid=1&verification_uri=abc",
  "user_code: abcdefghij1234567890abcd12345678",
  "device_code: zyxwvutsrq1234567890zyxw12345678",
  "poll_interval: 1s",
  "expires_at: 2026-12-19T01:08:01Z",
].join("\n");

describe("jimeng capability pack", () => {
  test("pins the official skill when the registry has it", () => {
    const resolved = resolveJimengCapabilityPack([{ slug: "dreamina-cli", latestVersion: 2 }]);
    expect(resolved.pack.displayName).toBe("即梦");
    expect(resolved.pack.skills).toEqual([{ slug: "dreamina-cli", version: 2 }]);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "dreamina",
      detectBin: "dreamina",
      detectArgs: ["--version"],
      loginArgs: ["login", "--headless"],
      loginCheckArgs: ["user_credit"],
      loginMode: "device_code",
      lockedVersion: "1.4.22",
    });
    expect(resolved.missingSkillSlugs).toEqual([]);
  });

  test("keeps the connector when the skill is not in the registry yet", () => {
    expect(resolveJimengCapabilityPack([]).missingSkillSlugs).toEqual(["dreamina-cli"]);
  });

  test("a headless login becomes checklogin, and the user code is not a hyphenated device code", () => {
    const material = dreaminaHeadlessLogin(headless);
    expect(material?.userCode).toBe("abcdefghij1234567890abcd12345678");
    expect(dreaminaUserCode(headless)).toBe(material?.userCode);
    expect(extractDeviceCode(headless)).toBeNull();
    expect(verificationQrUrl(headless)).toBe(
      "https://jimeng.jianying.com/ai-tool/cli-auth?qr_source_aid=1&verification_uri=abc",
    );
    const next = nextJimengLogin(JIMENG_CONNECTOR, headless, 0);
    expect(next?.loginArgs).toEqual([
      "login",
      "checklogin",
      "--device_code=zyxwvutsrq1234567890zyxw12345678",
      "--poll=30",
    ]);
    expect(nextJimengLogin(next ?? JIMENG_CONNECTOR, headless, 0)).toBeNull();
    expect(nextJimengLogin(JIMENG_CONNECTOR, headless, 1)).toBeNull();
    expect(nextJimengLogin(JIMENG_CONNECTOR, "已有登录态\n", 0)).toBeNull();
    expect(nextJimengLogin({ ...JIMENG_CONNECTOR, key: "other", detectBin: "other" }, headless, 0)).toBeNull();
  });
});
