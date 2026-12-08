import { describe, expect, it, vi } from "vitest";

import {
  registerNativePushToken,
  resolveApnsEnvironment,
  resolveApnsTopic,
} from "../features/notifications/push-registration";

function createNotifications(overrides: object = {}) {
  return {
    getPermissionsAsync: vi.fn().mockResolvedValue({ status: "undetermined" }),
    requestPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
    getDevicePushTokenAsync: vi.fn().mockResolvedValue({ type: "ios", data: "APNS" }),
    ...overrides,
  };
}

describe("registerNativePushToken", () => {
  it("requests permission and uploads an iOS APNs token", async () => {
    const notifications = createNotifications();
    const api = { upload: vi.fn().mockResolvedValue(undefined) };

    const result = await registerNativePushToken({
      notifications,
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "ios",
      appVersion: "0.1.0",
    });

    expect(result).toEqual({ status: "registered", provider: "apns" });
    expect(notifications.requestPermissionsAsync).toHaveBeenCalled();
    expect(api.upload).toHaveBeenCalledWith({
      userId: "user-1",
      deviceId: "device-1",
      platform: "ios",
      provider: "apns",
      token: "APNS",
      appVersion: "0.1.0",
      topic: null,
      environment: null,
    });
  });

  it("does not ask for a token when notification permission is denied", async () => {
    const notifications = createNotifications({
      requestPermissionsAsync: vi.fn().mockResolvedValue({ status: "denied" }),
    });
    const api = { upload: vi.fn().mockResolvedValue(undefined) };

    const result = await registerNativePushToken({
      notifications,
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "ios",
    });

    expect(result).toEqual({ status: "skipped", reason: "permission_denied" });
    expect(notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("skips Android when the EMAS SDK is not in the build", async () => {
    const notifications = createNotifications();
    const api = { upload: vi.fn().mockResolvedValue(undefined) };

    const result = await registerNativePushToken({
      notifications,
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "android",
    });

    expect(result).toEqual({ status: "skipped", reason: "unsupported_platform" });
    expect(notifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("registers the Android EMAS deviceId as an aliyun token, without APNs routing", async () => {
    const notifications = createNotifications();
    const api = { upload: vi.fn().mockResolvedValue(undefined) };
    const android = { getDeviceId: vi.fn().mockResolvedValue(" emas-device-1 ") };

    const result = await registerNativePushToken({
      notifications,
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "android",
      appVersion: "0.1.0",
      topic: "com.teamclu",
      environment: "production",
      android,
    });

    expect(result).toEqual({ status: "registered", provider: "aliyun" });
    expect(notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(api.upload).toHaveBeenCalledWith({
      userId: "user-1",
      deviceId: "device-1",
      platform: "android",
      provider: "aliyun",
      token: "emas-device-1",
      appVersion: "0.1.0",
    });
  });

  it("does not register Android without the notification permission or a deviceId", async () => {
    const api = { upload: vi.fn().mockResolvedValue(undefined) };
    const denied = await registerNativePushToken({
      notifications: createNotifications({
        requestPermissionsAsync: vi.fn().mockResolvedValue({ status: "denied" }),
      }),
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "android",
      android: { getDeviceId: vi.fn().mockResolvedValue("emas") },
    });
    expect(denied).toEqual({ status: "skipped", reason: "permission_denied" });

    const empty = await registerNativePushToken({
      notifications: createNotifications(),
      api,
      userId: "user-1",
      deviceId: "device-1",
      platform: "android",
      android: { getDeviceId: vi.fn().mockResolvedValue(null) },
    });
    expect(empty).toEqual({ status: "skipped", reason: "empty_token" });
    expect(api.upload).not.toHaveBeenCalled();
  });
});

describe("APNs topic and environment", () => {
  it("sends topic and environment with the token", async () => {
    const notifications = createNotifications({
      getPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
    });
    const api = { upload: vi.fn().mockResolvedValue(undefined) };
    await registerNativePushToken({
      notifications, api, userId: "u", deviceId: "d", platform: "ios",
      topic: "com.teamclu", environment: "sandbox",
    });
    expect(api.upload).toHaveBeenCalledWith(expect.objectContaining({ topic: "com.teamclu", environment: "sandbox" }));
  });

  it("uploads a rotated token without asking for permission again", async () => {
    const notifications = createNotifications();
    const api = { upload: vi.fn().mockResolvedValue(undefined) };
    const result = await registerNativePushToken({
      notifications, api, userId: "u", deviceId: "d", platform: "ios",
      topic: "com.teamclu", environment: "production", knownToken: "NEW",
    });
    expect(result).toEqual({ status: "registered", provider: "apns" });
    expect(notifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(api.upload).toHaveBeenCalledWith(expect.objectContaining({ token: "NEW", environment: "production" }));
  });

  it("prefers the installed bundle id, then config, then the Expo default", () => {
    expect(resolveApnsTopic({ nativeApplicationId: "com.teamclu.dev", configBundleId: "com.teamclu" })).toBe("com.teamclu.dev");
    expect(resolveApnsTopic({ nativeApplicationId: null, configBundleId: "com.teamclu" })).toBe("com.teamclu");
    expect(resolveApnsTopic({})).toBe("com.teamclu");
  });

  it.each([
    [{ override: "production", profileEnvironment: "development", isDevBundle: true }, "production"],
    [{ override: "sandbox", profileEnvironment: "production", isDevBundle: false }, "sandbox"],
    [{ profileEnvironment: "development", isDevBundle: false }, "sandbox"],
    [{ profileEnvironment: "production", isDevBundle: true }, "production"],
    [{ profileEnvironment: null, isDevBundle: false }, "production"], // App Store / TestFlight
    [{ profileEnvironment: null, isDevBundle: true }, "sandbox"], // simulator / Metro
  ] as const)("resolveApnsEnvironment(%o) = %s", (input, expected) => {
    expect(resolveApnsEnvironment(input)).toBe(expected);
  });
});
