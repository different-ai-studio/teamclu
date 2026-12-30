/**
 * Pure camera permission & scanner view-state logic for `DeviceLoginScreen`.
 * Kept free of React Native / Expo imports so it can be unit-tested in Node.
 */

export type CameraPermissionLike = {
  granted: boolean;
  canAskAgain: boolean;
};

export type ScannerFrameSize = {
  width: number;
  height: number;
};

export type DeviceLoginCameraState =
  | { kind: "loadingPermission" }
  | { kind: "needsPermission"; canAskAgain: boolean }
  | { kind: "mountError"; message: string }
  | { kind: "scanner"; shouldMountCamera: boolean };

/**
 * Decides what the scanning phase renders.
 *
 * - Never flashes the "Allow camera" button while `permission` is still `null`
 *   (the initial async `getCameraPermissionsAsync` lookup).
 * - Only mounts `<CameraView>` once the screen is focused, the app is in the
 *   foreground, and the container has non-zero measured dimensions (avoids
 *   Android CameraX `PreviewView` laying out its `SurfaceView` at 0×0).
 */
export function resolveDeviceLoginCameraState(args: {
  permission: CameraPermissionLike | null;
  mountError: string | null;
  isFocused: boolean;
  isAppActive: boolean;
  frameSize: ScannerFrameSize | null;
}): DeviceLoginCameraState {
  if (args.permission === null) {
    return { kind: "loadingPermission" };
  }
  if (!args.permission.granted) {
    return { kind: "needsPermission", canAskAgain: args.permission.canAskAgain };
  }
  if (args.mountError !== null) {
    return { kind: "mountError", message: args.mountError };
  }
  const hasSize =
    args.frameSize !== null &&
    Number.isFinite(args.frameSize.width) &&
    Number.isFinite(args.frameSize.height) &&
    args.frameSize.width > 0 &&
    args.frameSize.height > 0;
  return {
    kind: "scanner",
    shouldMountCamera: args.isFocused && args.isAppActive && hasSize,
  };
}

export type CameraPermissionActionResult =
  | { kind: "granted" }
  | { kind: "denied" }
  | { kind: "blocked" }
  | { kind: "openedSettings" }
  | { kind: "failed"; message: string };

/**
 * Runs the "Allow camera" / "Open Settings" action without silently swallowing
 * rejections. On Android, if `expo-camera`'s permission bridge rejects, falls
 * back to `PermissionsAndroid.request` and re-reads the status.
 */
export async function requestDeviceLoginCameraPermission(args: {
  permission: CameraPermissionLike | null;
  requestCameraPermission: () => Promise<CameraPermissionLike>;
  getCameraPermission: () => Promise<CameraPermissionLike>;
  openSettings: () => Promise<unknown> | void;
  requestAndroidFallback?: () => Promise<boolean>;
}): Promise<CameraPermissionActionResult> {
  if (args.permission && !args.permission.canAskAgain) {
    await args.openSettings();
    return { kind: "openedSettings" };
  }

  try {
    const next = await args.requestCameraPermission();
    if (next.granted) return { kind: "granted" };
    return next.canAskAgain ? { kind: "denied" } : { kind: "blocked" };
  } catch (err) {
    if (args.requestAndroidFallback) {
      try {
        await args.requestAndroidFallback();
        const refreshed = await args.getCameraPermission();
        if (refreshed.granted) return { kind: "granted" };
        return refreshed.canAskAgain ? { kind: "denied" } : { kind: "blocked" };
      } catch (fallbackErr) {
        return {
          kind: "failed",
          message: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        };
      }
    }
    return {
      kind: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
