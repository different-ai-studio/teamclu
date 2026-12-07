/**
 * Android push through Aliyun EMAS Mobile Push (#2234).
 *
 * Most Android users have no Google services, so FCM / the Expo push service
 * cannot reach them. The EMAS SDK (`aliyun-react-native-push`) holds its own
 * connection while the app runs and registers the phone with its vendor's push
 * service (Huawei, Honor, Xiaomi, OPPO, vivo, Meizu; FCM abroad) for when it is
 * killed. FC addresses the phone by the EMAS deviceId we register here.
 *
 * Native setup (manifest keys, vendor ids, the popup activity) is done by
 * plugins/withAliyunPush.js at prebuild; AppKey / AppSecret come from the
 * manifest, so `initPush` is called with empty strings.
 */

/** Must equal FC's ANDROID_NOTIFICATION_CHANNEL_ID (services/fc/src/lib/aliyun-push.ts). */
export const ANDROID_NOTIFICATION_CHANNEL_ID = "teamclu_messages";

/** The subset of `aliyun-react-native-push` this app uses. */
export type AliyunPushModule = {
  initPush: (appKey?: string, appSecret?: string) => Promise<{ code: string; errorMsg?: string }>;
  initAndroidThirdPush: () => Promise<{ code: string; errorMsg?: string }>;
  getDeviceId: () => Promise<string>;
  addNotificationOpenedCallback: (callback: (event: unknown) => void) => void;
  kAliyunPushSuccessCode: string;
};

/** expo-notifications' channel API (only what is used). */
export type NotificationChannelApi = {
  setNotificationChannelAsync: (
    id: string,
    channel: { name: string; importance: number; showBadge?: boolean; description?: string | null },
  ) => Promise<unknown>;
  AndroidImportance: { HIGH: number };
};

type Platform = { OS: string };

/**
 * The native module, or null off Android. The package is excluded from iOS
 * autolinking and builds its NativeEventEmitter at import time, so it must
 * never be imported on iOS — hence a lazy require instead of an import.
 */
export function loadAliyunPush(
  platform: Platform,
  requireModule: () => unknown = () => require("aliyun-react-native-push"),
): AliyunPushModule | null {
  if (platform.OS !== "android") return null;
  try {
    return requireModule() as AliyunPushModule;
  } catch {
    // A build made before the plugin was added has no native module.
    return null;
  }
}

/**
 * The channel FC posts to. Android 8+ drops a notification whose channel does
 * not exist, so this runs before anything can arrive. Idempotent.
 */
export async function ensureAndroidNotificationChannel(
  notifications: NotificationChannelApi,
  name: string,
): Promise<void> {
  await notifications.setNotificationChannelAsync(ANDROID_NOTIFICATION_CHANNEL_ID, {
    name,
    importance: notifications.AndroidImportance.HIGH,
    showBadge: true,
  });
}

let initPromise: Promise<boolean> | null = null;

/**
 * Initializes the SDK and the vendor channels once per process. Resolves true
 * when registration with EMAS succeeded (a deviceId is then available).
 */
export function initAliyunPush(mod: AliyunPushModule): Promise<boolean> {
  if (!initPromise) {
    initPromise = (async () => {
      // Empty strings: AppKey / AppSecret are read from the manifest
      // meta-data the config plugin wrote (never from the JS bundle).
      const result = await mod.initPush("", "");
      if (result?.code !== mod.kAliyunPushSuccessCode) return false;
      // Vendor channels whose ids are configured in the manifest; the others
      // are skipped natively.
      await mod.initAndroidThirdPush().catch(() => undefined);
      return true;
    })().catch(() => false);
    // A failed attempt (offline at launch) is retried on the next call.
    void initPromise.then((ok) => {
      if (!ok) initPromise = null;
    });
  }
  return initPromise;
}

/** Test hook. */
export function resetAliyunPushForTests() {
  initPromise = null;
}

/** The EMAS deviceId after a successful init, or null. */
export async function aliyunDeviceId(mod: AliyunPushModule): Promise<string | null> {
  if (!(await initAliyunPush(mod))) return null;
  const id = await mod.getDeviceId().catch(() => "");
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

type UnknownRecord = Record<string, unknown>;

/**
 * The ext parameters of an opened Aliyun notification as one record. Both
 * paths deliver `{ title, summary, extra }`, `extra` being the
 * AndroidExtParameters JSON (the popup activity builds the same shape);
 * flattened keys are accepted too.
 */
export function aliyunEventPayload(event: unknown): UnknownRecord | null {
  if (typeof event !== "object" || event === null) return null;
  const record = event as UnknownRecord;
  const out: UnknownRecord = {};
  const extra = record.extra;
  if (typeof extra === "string" && extra.trim()) {
    try {
      const parsed = JSON.parse(extra);
      if (parsed && typeof parsed === "object") Object.assign(out, parsed);
    } catch {
      // Not JSON: nothing to route on.
    }
  } else if (extra && typeof extra === "object") {
    Object.assign(out, extra);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "extra" || key === "title" || key === "summary") continue;
    if (out[key] === undefined) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Wraps an opened Aliyun notification in the shape expo-notifications hands
 * the response listener (`notification.request.content.data`), so the app's
 * one router — dedupe, team switch, focus message — handles both.
 */
export function aliyunEventToNotificationResponse(event: unknown): UnknownRecord | null {
  const data = aliyunEventPayload(event);
  if (!data) return null;
  const messageId = typeof data.message_id === "string" ? data.message_id : null;
  return {
    actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
    notification: {
      request: {
        identifier: messageId ? `aliyun:${messageId}` : "aliyun",
        content: { data },
        trigger: { type: "push" },
      },
    },
  };
}
