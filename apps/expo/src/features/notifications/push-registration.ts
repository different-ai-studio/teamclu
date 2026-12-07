import type { PushTokenApi } from "./push-token-api";

export type NativePushPlatform = "ios" | "android" | "desktop" | "web" | string;

export type NativePushNotificationsAdapter = {
  getPermissionsAsync: () => Promise<NotificationPermissionLike>;
  requestPermissionsAsync: () => Promise<NotificationPermissionLike>;
  getDevicePushTokenAsync: () => Promise<{ data?: unknown; type?: string }>;
};

export type NotificationPermissionLike = {
  granted?: boolean;
  status?: string;
};

export type PushRegistrationResult =
  | { status: "registered"; provider: "apns" }
  | {
      status: "skipped";
      reason:
        | "missing_identity"
        | "permission_denied"
        | "unsupported_platform"
        | "empty_token";
    };

export type ApnsEnvironment = "sandbox" | "production";

/** The Expo app's bundle id, used when the native one can't be read. */
export const EXPO_IOS_BUNDLE_ID = "com.teamclu";

/**
 * The APNs topic FC must address this token with: the bundle id actually
 * installed (`expo-application`'s `applicationId`), then app config, then the
 * known Expo id. A push sent under the native app's topic is rejected by APNs
 * (DeviceTokenNotForTopic), which is why FC needs it per row.
 */
export function resolveApnsTopic(input: {
  nativeApplicationId?: string | null;
  configBundleId?: string | null;
}): string {
  return input.nativeApplicationId?.trim() || input.configBundleId?.trim() || EXPO_IOS_BUNDLE_ID;
}

/**
 * Which APNs host the token belongs to.
 *
 * 1. A build-time override (`EXPO_PUBLIC_APNS_ENVIRONMENT`), for the odd build
 *    that needs pinning.
 * 2. The `aps-environment` of the embedded provisioning profile, which is what
 *    APNs actually keys the token on: `development` for dev-client and
 *    internal development builds, `production` for ad-hoc/enterprise.
 * 3. No embedded profile: App Store / TestFlight builds strip it, so that is
 *    production — unless this is a `__DEV__` bundle (simulator / Metro), which
 *    is always sandbox.
 */
export function resolveApnsEnvironment(input: {
  override?: string | null;
  profileEnvironment?: string | null;
  isDevBundle: boolean;
}): ApnsEnvironment {
  const override = input.override?.trim().toLowerCase();
  if (override === "sandbox" || override === "development") return "sandbox";
  if (override === "production") return "production";
  if (input.profileEnvironment === "development") return "sandbox";
  if (input.profileEnvironment === "production") return "production";
  return input.isDevBundle ? "sandbox" : "production";
}

export async function registerNativePushToken({
  notifications,
  api,
  userId,
  deviceId,
  platform,
  appVersion = null,
  topic = null,
  environment = null,
  knownToken = null,
}: {
  notifications: NativePushNotificationsAdapter;
  api: Pick<PushTokenApi, "upload">;
  userId: string | null | undefined;
  deviceId: string | null | undefined;
  platform: NativePushPlatform;
  appVersion?: string | null;
  topic?: string | null;
  environment?: ApnsEnvironment | null;
  /**
   * A token iOS just handed over (`addPushTokenListener` on rotation): upload
   * it as-is. Permission was necessarily granted for it to exist.
   */
  knownToken?: string | null;
}): Promise<PushRegistrationResult> {
  if (!userId || !deviceId) return { status: "skipped", reason: "missing_identity" };
  if (platform !== "ios") {
    return { status: "skipped", reason: "unsupported_platform" };
  }

  const rotated = knownToken?.trim() ?? "";
  if (rotated) {
    await api.upload({
      userId, deviceId, platform: "ios", provider: "apns", token: rotated, appVersion, topic, environment,
    });
    return { status: "registered", provider: "apns" };
  }

  const existingPermission = await notifications.getPermissionsAsync();
  const permission = isGranted(existingPermission)
    ? existingPermission
    : await notifications.requestPermissionsAsync();
  if (!isGranted(permission)) {
    return { status: "skipped", reason: "permission_denied" };
  }

  const tokenResult = await notifications.getDevicePushTokenAsync();
  const token = typeof tokenResult.data === "string" ? tokenResult.data.trim() : "";
  if (!token) return { status: "skipped", reason: "empty_token" };

  await api.upload({
    userId,
    deviceId,
    platform: "ios",
    provider: "apns",
    token,
    appVersion,
    topic,
    environment,
  });
  return { status: "registered", provider: "apns" };
}

function isGranted(permission: NotificationPermissionLike): boolean {
  return permission.granted === true || permission.status === "granted";
}
