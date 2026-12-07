import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const plugin = require("../../plugins/withAliyunPush");

function manifest() {
  return {
    manifest: {
      $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
      "uses-permission": [{ $: { "android:name": "android.permission.INTERNET" } }],
      application: [
        {
          $: { "android:name": ".MainApplication" },
          activity: [{ $: { "android:name": ".MainActivity" } }],
          receiver: [{ $: { "android:name": "com.aliyun.ams.push.AliyunPushMessageReceiver" } }],
        },
      ],
    },
  };
}

describe("withAliyunPush config plugin helpers", () => {
  it("adds the repositories and pins one matched EMAS set, once", () => {
    const gradle = "buildscript {\n}\nallprojects {\n  repositories {\n    google()\n  }\n}\n";
    const once = plugin.addProjectGradleConfig(gradle);
    const twice = plugin.addProjectGradleConfig(once);
    expect(twice).toBe(once);
    expect(once).toContain("maven { url 'https://maven.aliyun.com/nexus/content/repositories/releases/' }");
    expect(once).toContain("maven { url 'https://developer.huawei.com/repo/' }");
    expect(once).toContain("maven { url 'https://developer.hihonor.com/repo' }");
    expect(once).toContain("details.requested.group == 'com.aliyun.ams'");
    expect(once).toContain("'alicloud-android-third-push-huawei': '3.10.1',");
    // Every adapter is pinned to the same third-push release.
    expect(new Set(Object.values(plugin.EMAS_VERSIONS))).toEqual(new Set(["3.10.1"]));
  });

  it("puts the EMAS SDK on the app's compile classpath, once", () => {
    const gradle = 'dependencies {\n    implementation("com.facebook.react:react-android")\n}';
    const once = plugin.addAppDependencies(gradle);
    expect(plugin.addAppDependencies(once)).toBe(once);
    expect(once).toContain('implementation("com.aliyun.ams:alicloud-android-push:3.10.1")');
    expect(once).toContain('implementation("com.aliyun.ams:alicloud-android-third-push:3.10.1")');
    expect(() => plugin.addAppDependencies("dependencies {}")).toThrow(/template changed/);
  });

  it("writes only the meta-data whose env value is set, with each SDK's prefix", () => {
    const entries = plugin.pushMetaData({
      EMAS_APP_KEY: "335545921",
      EMAS_APP_SECRET: " s3cret ",
      EMAS_HUAWEI_APP_ID: "10492024",
      EMAS_XIAOMI_APP_ID: "2882303761517",
      EMAS_XIAOMI_APP_KEY: "id=5701751",
      EMAS_VIVO_APP_ID: "105",
      EMAS_OPPO_APP_KEY: "",
    });
    expect(entries).toEqual([
      { name: "com.alibaba.app.appkey", value: "335545921" },
      { name: "com.alibaba.app.appsecret", value: "s3cret" },
      { name: "com.huawei.hms.client.appid", value: "appid=10492024" },
      { name: "com.vivo.push.app_id", value: "105" },
      { name: "com.xiaomi.push.id", value: "id=2882303761517" },
      { name: "com.xiaomi.push.key", value: "id=5701751" },
    ]);
    expect(plugin.pushMetaData({})).toEqual([]);
  });

  it("declares the receiver, the exported popup activity and badge permissions, idempotently", () => {
    const env = { EMAS_APP_KEY: "1", EMAS_APP_SECRET: "2" };
    const once = plugin.applyManifest(manifest(), "com.teamclu", env);
    const twice = plugin.applyManifest(JSON.parse(JSON.stringify(once)), "com.teamclu", env);
    expect(twice).toEqual(once);

    const app = once.manifest.application[0];
    expect(app.receiver).toHaveLength(1);
    expect(app.receiver[0].$).toEqual({ "android:name": "com.teamclu.push.TeamCluPushReceiver", "android:exported": "false" });
    const actions = app.receiver[0]["intent-filter"].map((f: any) => f.action[0].$["android:name"]);
    expect(actions).toEqual([
      "com.alibaba.push2.action.NOTIFICATION_OPENED",
      "com.alibaba.push2.action.NOTIFICATION_REMOVED",
      "com.alibaba.sdk.android.push.RECEIVE",
    ]);

    const popup = app.activity.find((a: any) => a.$["android:name"] === "com.teamclu.push.TeamCluPopupActivity");
    expect(popup.$["android:exported"]).toBe("true");
    expect(app["meta-data"]).toEqual([
      { $: { "android:name": "com.alibaba.app.appkey", "android:value": "1" } },
      { $: { "android:name": "com.alibaba.app.appsecret", "android:value": "2" } },
    ]);
    const permissions = once.manifest["uses-permission"].map((p: any) => p.$["android:name"]);
    expect(permissions).toContain("com.huawei.android.launcher.permission.CHANGE_BADGE");
    expect(permissions).toContain("com.hihonor.android.launcher.permission.CHANGE_BADGE");
    expect(permissions).toContain("com.vivo.notification.permission.BADGE_ICON");
    expect(() => plugin.applyManifest(manifest(), undefined, env)).toThrow(/android.package/);
  });

  it("emits the receiver and popup activity into the app package", () => {
    const root = mkdtempSync(join(tmpdir(), "aliyun-push-plugin-"));
    plugin.writePushSources(root, "com.teamclu");
    const dir = join(root, "android/app/src/main/java/com/teamclu/push");
    const receiver = readFileSync(join(dir, "TeamCluPushReceiver.kt"), "utf8");
    const popup = readFileSync(join(dir, "TeamCluPopupActivity.kt"), "utf8");
    expect(receiver).toContain("package com.teamclu.push");
    expect(receiver).toContain("class TeamCluPushReceiver : AliyunPushMessageReceiver()");
    expect(receiver).toContain("override fun showNotificationNow(context: Context, map: Map<String, String>): Boolean");
    expect(popup).toContain("class TeamCluPopupActivity : AndroidPopupActivity()");
    expect(popup).toContain("override fun onSysNoticeOpened(title: String?, summary: String?, extMap: Map<String, String>?)");
    expect(popup).toContain("AliyunPushEventEmitter.getInstance().onNotificationOpened(");
  });

  it("names the classes FC sends (aliyun-push.ts ANDROID_POPUP_ACTIVITY)", () => {
    const fc = readFileSync(join(__dirname, "../../../../services/fc/src/lib/aliyun-push.ts"), "utf8");
    expect(fc).toContain("export const ANDROID_APP_PACKAGE = 'com.teamclu';");
    expect(fc).toContain("`${ANDROID_APP_PACKAGE}.push.TeamCluPopupActivity`");
    expect(fc).toContain("export const ANDROID_NOTIFICATION_CHANNEL_ID = 'teamclu_messages';");
  });

  it("appends the ProGuard rules once", () => {
    const once = plugin.addProguardRules("# existing\n");
    expect(plugin.addProguardRules(once)).toBe(once);
    expect(once).toContain("-keep class com.alibaba.** {*;}");
    expect(once.startsWith("# existing")).toBe(true);
  });
});
