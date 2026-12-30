import { describe, expect, it, vi } from "vitest";

import {
  requestDeviceLoginCameraPermission,
  resolveDeviceLoginCameraState,
} from "../features/onboarding/device-login-camera";

describe("resolveDeviceLoginCameraState", () => {
  it("stays in loadingPermission while the initial permission lookup is null", () => {
    expect(
      resolveDeviceLoginCameraState({
        permission: null,
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "loadingPermission" });
  });

  it("reports needsPermission with canAskAgain when not granted", () => {
    expect(
      resolveDeviceLoginCameraState({
        permission: { granted: false, canAskAgain: true },
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "needsPermission", canAskAgain: true });

    expect(
      resolveDeviceLoginCameraState({
        permission: { granted: false, canAskAgain: false },
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "needsPermission", canAskAgain: false });
  });

  it("surfaces mountError instead of a blank scanner when CameraView fails", () => {
    expect(
      resolveDeviceLoginCameraState({
        permission: { granted: true, canAskAgain: true },
        mountError: "No supported surface combination",
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "mountError", message: "No supported surface combination" });
  });

  it("waits for non-zero measured dimensions, focus, and active AppState before mounting CameraView", () => {
    const granted = { granted: true, canAskAgain: true };

    expect(
      resolveDeviceLoginCameraState({
        permission: granted,
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: null,
      }),
    ).toEqual({ kind: "scanner", shouldMountCamera: false });

    expect(
      resolveDeviceLoginCameraState({
        permission: granted,
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 0, height: 320 },
      }),
    ).toEqual({ kind: "scanner", shouldMountCamera: false });

    expect(
      resolveDeviceLoginCameraState({
        permission: granted,
        mountError: null,
        isFocused: false,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "scanner", shouldMountCamera: false });

    expect(
      resolveDeviceLoginCameraState({
        permission: granted,
        mountError: null,
        isFocused: true,
        isAppActive: false,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "scanner", shouldMountCamera: false });

    expect(
      resolveDeviceLoginCameraState({
        permission: granted,
        mountError: null,
        isFocused: true,
        isAppActive: true,
        frameSize: { width: 320, height: 320 },
      }),
    ).toEqual({ kind: "scanner", shouldMountCamera: true });
  });
});

describe("requestDeviceLoginCameraPermission", () => {
  it("opens system settings directly when canAskAgain is false", async () => {
    const openSettings = vi.fn(async () => {});
    const requestCameraPermission = vi.fn(async () => ({ granted: false, canAskAgain: false }));
    const getCameraPermission = vi.fn(async () => ({ granted: false, canAskAgain: false }));

    const result = await requestDeviceLoginCameraPermission({
      permission: { granted: false, canAskAgain: false },
      requestCameraPermission,
      getCameraPermission,
      openSettings,
    });

    expect(result).toEqual({ kind: "openedSettings" });
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(requestCameraPermission).not.toHaveBeenCalled();
  });

  it("returns granted / denied / blocked from expo-camera permission response", async () => {
    const openSettings = vi.fn();
    const getCameraPermission = vi.fn(async () => ({ granted: false, canAskAgain: true }));

    await expect(
      requestDeviceLoginCameraPermission({
        permission: { granted: false, canAskAgain: true },
        requestCameraPermission: async () => ({ granted: true, canAskAgain: true }),
        getCameraPermission,
        openSettings,
      }),
    ).resolves.toEqual({ kind: "granted" });

    await expect(
      requestDeviceLoginCameraPermission({
        permission: { granted: false, canAskAgain: true },
        requestCameraPermission: async () => ({ granted: false, canAskAgain: true }),
        getCameraPermission,
        openSettings,
      }),
    ).resolves.toEqual({ kind: "denied" });

    await expect(
      requestDeviceLoginCameraPermission({
        permission: { granted: false, canAskAgain: true },
        requestCameraPermission: async () => ({ granted: false, canAskAgain: false }),
        getCameraPermission,
        openSettings,
      }),
    ).resolves.toEqual({ kind: "blocked" });
  });

  it("falls back to Android PermissionsAndroid and refreshes status when expo-camera rejects", async () => {
    const requestAndroidFallback = vi.fn(async () => true);
    const getCameraPermission = vi.fn(async () => ({ granted: true, canAskAgain: true }));

    const result = await requestDeviceLoginCameraPermission({
      permission: { granted: false, canAskAgain: true },
      requestCameraPermission: async () => {
        throw new Error("bridge failed");
      },
      getCameraPermission,
      openSettings: vi.fn(),
      requestAndroidFallback,
    });

    expect(result).toEqual({ kind: "granted" });
    expect(requestAndroidFallback).toHaveBeenCalledTimes(1);
    expect(getCameraPermission).toHaveBeenCalledTimes(1);
  });

  it("reports failure when permission request rejects without a working fallback", async () => {
    const result = await requestDeviceLoginCameraPermission({
      permission: { granted: false, canAskAgain: true },
      requestCameraPermission: async () => {
        throw new Error("permission module unavailable");
      },
      getCameraPermission: async () => ({ granted: false, canAskAgain: true }),
      openSettings: vi.fn(),
    });

    expect(result).toEqual({ kind: "failed", message: "permission module unavailable" });
  });
});
