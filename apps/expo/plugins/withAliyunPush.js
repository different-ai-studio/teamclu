/**
 * Android push through Aliyun EMAS Mobile Push (#2234).
 *
 * `aliyun-react-native-push` ships the JS API and the native module but leaves
 * the app to do the rest by hand; this plugin does it at `expo prebuild`:
 *
 *  - Maven repositories (Aliyun, Huawei, Honor) and one pinned, matching set
 *    of EMAS SDK versions. The library declares `[3.9.4.1,4.0)` ranges, which
 *    resolve to whatever is newest on the day of the build, and the vendor
 *    adapters only work against the same third-push release.
 *  - AndroidManifest meta-data: the EMAS AppKey / AppSecret and each vendor's
 *    app id / key, read from the environment at prebuild time (EAS secrets or
 *    a local shell). Nothing secret is written into the repository; a value
 *    that is not set is simply left out, and that vendor stays off.
 *  - Our own push receiver (suppresses the system notification while the app
 *    is in front — the open screens already show the message) and the
 *    vendor-channel click target (`TeamCluPopupActivity`, an
 *    AndroidPopupActivity): FC names it in AndroidPopupActivity, so the two
 *    must stay equal (services/fc/src/lib/aliyun-push.ts).
 *  - Badge permissions (Huawei / Honor / vivo) and ProGuard keep rules.
 *
 * iOS is untouched: iOS keeps APNs, and the package is excluded from iOS
 * autolinking in react-native.config.js.
 */
const fs = require("fs");
const path = require("path");
const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withProjectBuildGradle,
} = require("expo/config-plugins");

/** The matched EMAS 3.10.1 set (every vendor adapter depends on third-push 3.10.1). */
const EMAS_VERSIONS = {
  "alicloud-android-push": "3.10.1",
  "alicloud-android-third-push": "3.10.1",
  "alicloud-android-third-push-huawei": "3.10.1",
  "alicloud-android-third-push-xiaomi": "3.10.1",
  "alicloud-android-third-push-oppo": "3.10.1",
  "alicloud-android-third-push-vivo": "3.10.1",
  "alicloud-android-third-push-meizu": "3.10.1",
  "alicloud-android-third-push-honor": "3.10.1",
  "alicloud-android-third-push-fcm": "3.10.1",
};

const MAVEN_REPOS = [
  "https://maven.aliyun.com/nexus/content/repositories/releases/",
  "https://developer.huawei.com/repo/",
  "https://developer.hihonor.com/repo",
];

const GRADLE_MARKER = "// @generated withAliyunPush";

/** Native classes this plugin writes, relative to the app package. */
const RECEIVER_CLASS = "push.TeamCluPushReceiver";
const POPUP_ACTIVITY_CLASS = "push.TeamCluPopupActivity";

/**
 * Manifest meta-data → environment variable, with the value prefix each SDK
 * expects. Huawei reads `appid=` itself; vivo / Honor want the bare value; the
 * EMAS adapter layer reads OPPO / Xiaomi / Meizu / FCM and strips `id=`, which
 * stops a numeric value from being turned into `1.2E8` by the manifest merger.
 */
const META_DATA = [
  { name: "com.alibaba.app.appkey", env: "EMAS_APP_KEY", prefix: "" },
  { name: "com.alibaba.app.appsecret", env: "EMAS_APP_SECRET", prefix: "" },
  { name: "com.huawei.hms.client.appid", env: "EMAS_HUAWEI_APP_ID", prefix: "appid=" },
  { name: "com.vivo.push.app_id", env: "EMAS_VIVO_APP_ID", prefix: "" },
  { name: "com.vivo.push.api_key", env: "EMAS_VIVO_API_KEY", prefix: "" },
  { name: "com.hihonor.push.app_id", env: "EMAS_HONOR_APP_ID", prefix: "" },
  { name: "com.oppo.push.key", env: "EMAS_OPPO_APP_KEY", prefix: "id=" },
  { name: "com.oppo.push.secret", env: "EMAS_OPPO_APP_SECRET", prefix: "id=" },
  { name: "com.xiaomi.push.id", env: "EMAS_XIAOMI_APP_ID", prefix: "id=" },
  { name: "com.xiaomi.push.key", env: "EMAS_XIAOMI_APP_KEY", prefix: "id=" },
  { name: "com.meizu.push.id", env: "EMAS_MEIZU_APP_ID", prefix: "id=" },
  { name: "com.meizu.push.key", env: "EMAS_MEIZU_APP_KEY", prefix: "id=" },
  { name: "com.gcm.push.sendid", env: "EMAS_FCM_SENDER_ID", prefix: "id=" },
  { name: "com.gcm.push.applicationid", env: "EMAS_FCM_APPLICATION_ID", prefix: "id=" },
  { name: "com.gcm.push.projectid", env: "EMAS_FCM_PROJECT_ID", prefix: "id=" },
  { name: "com.gcm.push.api.key", env: "EMAS_FCM_API_KEY", prefix: "id=" },
];

const BADGE_PERMISSIONS = [
  "com.huawei.android.launcher.permission.CHANGE_BADGE",
  "com.hihonor.android.launcher.permission.CHANGE_BADGE",
  "com.vivo.notification.permission.BADGE_ICON",
];

const RECEIVER_ACTIONS = [
  "com.alibaba.push2.action.NOTIFICATION_OPENED",
  "com.alibaba.push2.action.NOTIFICATION_REMOVED",
  "com.alibaba.sdk.android.push.RECEIVE",
];

const PROGUARD_MARKER = "# @generated withAliyunPush";
const PROGUARD_RULES = `${PROGUARD_MARKER}
-keepclasseswithmembernames class ** {
    native <methods>;
}
-keepattributes Signature
-keep class sun.misc.Unsafe { *; }
-keep class com.taobao.** {*;}
-keep class com.alibaba.** {*;}
-keep class com.alipay.** {*;}
-keep class com.ut.** {*;}
-keep class com.ta.** {*;}
-keep class anet.**{*;}
-keep class anetwork.**{*;}
-keep class org.android.spdy.**{*;}
-keep class org.android.agoo.**{*;}
-keep class com.aliyun.ams.push.** {*;}
-dontwarn com.taobao.**
-dontwarn com.alibaba.**
-dontwarn com.alipay.**
-dontwarn anet.**
-dontwarn org.android.spdy.**
-dontwarn org.android.agoo.**
-dontwarn anetwork.**
-dontwarn com.ut.**
-dontwarn com.ta.**
`;

/** The meta-data entries to write, from the environment; unset values are left out. */
function pushMetaData(env = process.env) {
  const out = [];
  for (const entry of META_DATA) {
    const raw = env[entry.env];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) continue;
    out.push({ name: entry.name, value: value.startsWith(entry.prefix) ? value : `${entry.prefix}${value}` });
  }
  return out;
}

/**
 * Root build.gradle: the repositories and the pinned EMAS versions, applied to
 * every project so the library module compiles against the same set the APK
 * ships.
 */
function addProjectGradleConfig(contents) {
  if (contents.includes(GRADLE_MARKER)) return contents;
  const repos = MAVEN_REPOS.map((url) => `    maven { url '${url}' }`).join("\n");
  const versions = Object.entries(EMAS_VERSIONS)
    .map(([name, version]) => `    '${name}': '${version}',`)
    .join("\n");
  return `${contents.trimEnd()}

${GRADLE_MARKER}
def teamcluEmasVersions = [
${versions}
]
allprojects {
  repositories {
${repos}
  }
  configurations.all {
    resolutionStrategy.eachDependency { details ->
      def pinned = teamcluEmasVersions[details.requested.name]
      if (details.requested.group == 'com.aliyun.ams' && pinned != null) {
        details.useVersion(pinned)
        details.because('withAliyunPush: one matched EMAS SDK set')
      }
    }
  }
}
`;
}

/**
 * App build.gradle: the receiver and popup activity this plugin writes extend
 * classes from the EMAS SDK, which the library only has as `implementation`
 * (not on the app's compile classpath).
 */
const APP_DEPENDENCIES = [
  `    implementation("com.aliyun.ams:alicloud-android-push:${EMAS_VERSIONS["alicloud-android-push"]}")`,
  `    implementation("com.aliyun.ams:alicloud-android-third-push:${EMAS_VERSIONS["alicloud-android-third-push"]}")`,
];

function addAppDependencies(contents) {
  if (contents.includes("com.aliyun.ams:alicloud-android-push:")) return contents;
  const anchor = '    implementation("com.facebook.react:react-android")';
  if (!contents.includes(anchor)) {
    throw new Error("withAliyunPush: couldn't find the react-android dependency in app/build.gradle; the template changed.");
  }
  return contents.replace(anchor, `${anchor}\n${APP_DEPENDENCIES.join("\n")}`);
}

function addProguardRules(contents) {
  if (contents.includes(PROGUARD_MARKER)) return contents;
  return `${contents.trimEnd()}\n\n${PROGUARD_RULES}`;
}

function setMetaData(application, name, value) {
  application["meta-data"] = (application["meta-data"] ?? []).filter((m) => m.$["android:name"] !== name);
  application["meta-data"].push({ $: { "android:name": name, "android:value": value } });
}

/** Applies everything this plugin needs to a parsed AndroidManifest (idempotent). */
function applyManifest(manifest, androidPackage, env = process.env) {
  if (!androidPackage) {
    throw new Error("withAliyunPush: android.package is required to name the push receiver and popup activity.");
  }
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);

  for (const { name, value } of pushMetaData(env)) setMetaData(application, name, value);

  const receiverName = `${androidPackage}.${RECEIVER_CLASS}`;
  application.receiver = (application.receiver ?? []).filter(
    (r) => r.$["android:name"] !== receiverName
      // The library's own receiver must not be declared too, or every push
      // is handled twice.
      && r.$["android:name"] !== "com.aliyun.ams.push.AliyunPushMessageReceiver",
  );
  application.receiver.push({
    $: { "android:name": receiverName, "android:exported": "false" },
    "intent-filter": RECEIVER_ACTIONS.map((action) => ({ action: [{ $: { "android:name": action } }] })),
  });

  const popupName = `${androidPackage}.${POPUP_ACTIVITY_CLASS}`;
  application.activity = (application.activity ?? []).filter((a) => a.$["android:name"] !== popupName);
  application.activity.push({
    $: {
      "android:name": popupName,
      // Vendor push services start it from outside the app.
      "android:exported": "true",
      "android:noHistory": "true",
      "android:excludeFromRecents": "true",
      "android:launchMode": "singleTask",
      "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
    },
  });

  manifest.manifest["uses-permission"] = manifest.manifest["uses-permission"] ?? [];
  for (const permission of BADGE_PERMISSIONS) {
    if (!manifest.manifest["uses-permission"].some((p) => p.$["android:name"] === permission)) {
      manifest.manifest["uses-permission"].push({ $: { "android:name": permission } });
    }
  }
  return manifest;
}

const receiverSource = (pkg) => `package ${pkg}.push

import android.app.ActivityManager
import android.content.Context
import com.aliyun.ams.push.AliyunPushMessageReceiver

/**
 * The library's receiver, plus: no system notification while the app is in
 * front. The open screens already show the message live (MQTT), which is also
 * what FC's foreground presence and the iOS app do. The JS notification
 * callback still fires. Generated by plugins/withAliyunPush.js.
 */
class TeamCluPushReceiver : AliyunPushMessageReceiver() {
  override fun showNotificationNow(context: Context, map: Map<String, String>): Boolean {
    if (isAppInForeground()) return false
    return super.showNotificationNow(context, map)
  }

  private fun isAppInForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }
}
`;

const popupActivitySource = (pkg) => `package ${pkg}.push

import android.content.Intent
import com.alibaba.sdk.android.push.AndroidPopupActivity
import com.aliyun.ams.push.AliyunPushEventEmitter
import org.json.JSONObject

/**
 * Click target of a notification delivered through a phone vendor's push
 * service (Huawei, Xiaomi, OPPO, vivo, Honor, Meizu) while the app was not
 * running — FC sends its name as AndroidPopupActivity. The ext parameters are
 * handed to JS as the same "notification opened" event the Aliyun channel
 * emits (cached until JS listens), so both paths share one router. Generated
 * by plugins/withAliyunPush.js.
 */
class TeamCluPopupActivity : AndroidPopupActivity() {
  override fun onSysNoticeOpened(title: String?, summary: String?, extMap: Map<String, String>?) {
    val extra = JSONObject()
    extMap?.forEach { (key, value) -> extra.put(key, value) }
    AliyunPushEventEmitter.getInstance().onNotificationOpened(title ?: "", summary ?: "", extra.toString())
    openApp()
  }

  override fun onNotPushData(intent: Intent?) {
    openApp()
  }

  override fun onParseFailed(intent: Intent?) {
    openApp()
  }

  private fun openApp() {
    packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      startActivity(launch)
    }
    finish()
  }
}
`;

function writePushSources(projectRoot, androidPackage) {
  const dir = path.join(projectRoot, "android/app/src/main/java", ...androidPackage.split("."), "push");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "TeamCluPushReceiver.kt"), receiverSource(androidPackage));
  fs.writeFileSync(path.join(dir, "TeamCluPopupActivity.kt"), popupActivitySource(androidPackage));
}

function withAliyunPush(config) {
  const androidPackage = config.android?.package;

  config = withProjectBuildGradle(config, (mod) => {
    if (mod.modResults.language !== "groovy") {
      throw new Error("withAliyunPush: expected a Groovy android/build.gradle.");
    }
    mod.modResults.contents = addProjectGradleConfig(mod.modResults.contents);
    return mod;
  });

  config = withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = addAppDependencies(mod.modResults.contents);
    return mod;
  });

  config = withAndroidManifest(config, (mod) => {
    applyManifest(mod.modResults, androidPackage);
    return mod;
  });

  config = withDangerousMod(config, [
    "android",
    async (mod) => {
      const root = mod.modRequest.platformProjectRoot;
      writePushSources(mod.modRequest.projectRoot, androidPackage);
      const proguard = path.join(root, "app/proguard-rules.pro");
      const current = fs.existsSync(proguard) ? fs.readFileSync(proguard, "utf8") : "";
      fs.writeFileSync(proguard, addProguardRules(current));
      return mod;
    },
  ]);

  return config;
}

module.exports = withAliyunPush;
module.exports.EMAS_VERSIONS = EMAS_VERSIONS;
module.exports.META_DATA = META_DATA;
module.exports.pushMetaData = pushMetaData;
module.exports.addProjectGradleConfig = addProjectGradleConfig;
module.exports.addProguardRules = addProguardRules;
module.exports.addAppDependencies = addAppDependencies;
module.exports.applyManifest = applyManifest;
module.exports.receiverSource = receiverSource;
module.exports.popupActivitySource = popupActivitySource;
module.exports.writePushSources = writePushSources;
