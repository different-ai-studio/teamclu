import { describe, expect, test } from "vitest";
import {
  extractDeviceCode,
  extractLoginLinks,
  joinArgv,
  loginFieldsFor,
  normalizeLoginArgs,
  splitArgv,
  loginStatusLine,
  verificationQrUrl,
} from "./login";

describe("capability pack login helpers", () => {
  test("links come out once each, without trailing punctuation", () => {
    const output = [
      "Opening https://dash.cloudflare.com/oauth2/auth?response_type=code&state=abc.",
      "If it did not open, visit (https://dash.cloudflare.com/oauth2/auth?response_type=code&state=abc)",
      "Then go to https://github.com/login/device",
    ].join("\n");
    expect(extractLoginLinks(output)).toEqual([
      "https://dash.cloudflare.com/oauth2/auth?response_type=code&state=abc",
      "https://github.com/login/device",
    ]);
    expect(extractLoginLinks("no links here")).toEqual([]);
  });

  test("a device-flow QR uses the verification URL, not a later documentation link", () => {
    const verify = "https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-EF12";
    const text = [
      "在浏览器中打开以下链接进行认证:",
      "",
      ` ${verify}`,
      "",
      "See https://open.feishu.cn/document/home/index",
    ].join("\n");
    expect(verificationQrUrl(text)).toBe(verify);
    const json = JSON.stringify({
      verification_uri: "https://accounts.feishu.cn/oauth/v1/device/verify",
      verification_uri_complete: verify,
      hint: "docs https://open.feishu.cn/document/home/index",
    });
    expect(verificationQrUrl(json)).toBe(verify);
    const initUrl = "https://open.feishu.cn/page/cli?user_code=7F4X-9Q2R&lpv=1.0.101&from=cli";
    expect(verificationQrUrl(`████\n打开以下链接配置应用:\n\n  ${initUrl}\n\n等待配置应用...`)).toBe(initUrl);
    expect(verificationQrUrl("no links here")).toBeNull();
  });

  test("the status line is the latest short line, skipping the URL and the agent essay", () => {
    const output = [
      "在浏览器中打开以下链接进行认证:",
      "https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-EF12",
      "[AI agent] MUST generate QR code AND display it to the user. Then run lark-cli auth login --no-wait --json",
      "Waiting for user authorization...",
    ].join("\n");
    expect(loginStatusLine(output)).toBe("Waiting for user authorization...");
    expect(loginStatusLine("https://accounts.feishu.cn/only-a-url")).toBeNull();
  });

  test("a device code is found, but not inside a URL or in lowercase hex", () => {
    expect(extractDeviceCode("! First copy your one-time code: 3A1F-BC92\nPress Enter")).toBe("3A1F-BC92");
    expect(extractDeviceCode("open https://example.com/ABCD-EFGH?x=1")).toBeNull();
    expect(extractDeviceCode("request id 9f1c2a7b-41de-4c11")).toBeNull();
    expect(extractDeviceCode("code WDJB-MJHT-AB12 expires in 15m")).toBe("WDJB-MJHT-AB12");
  });

  test("argv splits on whitespace and keeps quoted spaces", () => {
    expect(splitArgv("  auth  login --scopes \"read write\" ")).toEqual([
      "auth",
      "login",
      "--scopes",
      "read write",
    ]);
    expect(splitArgv("")).toEqual([]);
    expect(joinArgv(["auth", "login", "read write"])).toBe('auth login "read write"');
    expect(splitArgv(joinArgv(["a b", "c"]))).toEqual(["a b", "c"]);
  });

  test("login argv is shaped to what each mode accepts", () => {
    expect(normalizeLoginArgs("qrcode", ["auth", "init"])).toEqual(["auth", "init", "--output-qrcode"]);
    expect(normalizeLoginArgs("qrcode", ["auth", "--output-qrcode"])).toEqual(["auth", "--output-qrcode"]);
    expect(normalizeLoginArgs("token", ["login"])).toEqual([]);
    expect(normalizeLoginArgs("browser", ["login"])).toEqual(["login"]);
    expect(loginFieldsFor("none").allowsLoginCheck).toBe(false);
    expect(loginFieldsFor("token")).toMatchObject({ needsLoginCheck: false, allowsLoginCheck: true });
    expect(loginFieldsFor("device_code").needsLoginCheck).toBe(true);
  });
});
