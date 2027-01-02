import { Ionicons } from "@expo/vector-icons";
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
  type CameraMountError,
  type CameraType,
} from "expo-camera";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from "react-native";

import { captureCameraMountError } from "../../../lib/telemetry/sentry";
import { isCompactLandscape, scannerFrameSize } from "../../../ui/layout-metrics";
import { colors, radii, spacing, typography } from "../../../ui/theme";
import {
  createDeviceLoginFlow,
  displayDeviceLoginServer,
  normalizeDeviceLoginServer,
  type DeviceLoginClient,
  type DeviceLoginEndedOutcome,
  type DeviceLoginServerProbeFailure,
} from "../device-login";
import {
  requestDeviceLoginCameraPermission,
  resolveDeviceLoginCameraState,
  type ScannerFrameSize,
} from "../device-login-camera";
import type { ProbeOutcome } from "../../../lib/cloud-api/server-endpoint";

/** Shown to the desktop when it asks the user to confirm ("iPhone", "Pixel 8"). */
export function deviceLoginLabel(): string {
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  if (Platform.OS === "android") {
    const model = (Platform.constants as { Model?: unknown }).Model;
    return typeof model === "string" && model.trim() ? model.trim() : "Android";
  }
  return "Phone";
}

type DeviceLoginScreenProps = {
  client: DeviceLoginClient;
  /**
   * From a `…/device-login?code=…(&server=…)` link (deep link or the landing
   * page's 打开 App button). Asks for confirmation before claiming — a link
   * may have been planted by someone else.
   */
  initialCode?: string | null;
  initialServer?: string | null;
  /** Whether this route currently holds navigation focus (gates CameraView). */
  isFocused?: boolean;
  /** Current Cloud API base URL, used to detect whether a QR/link switches servers. */
  currentServer?: () => string | null;
  /** Persists the override and rebuilds the Cloud API / auth stack. */
  adoptServer?: (server: string) => Promise<void>;
  probeServer?: (server: string) => Promise<ProbeOutcome>;
  createClient?: (baseUrl: string) => DeviceLoginClient;
  onBack: () => void;
  /** Adopts the approved session (onboarding controller `signInWithDeviceLogin`). */
  adopt: (refreshToken: string) => Promise<void>;
};

/**
 * 扫码登录 (#2322). Scan the QR code the signed-in desktop shows, type the
 * shown number on the desktop, and land signed in as the same account.
 * Leaving the screen (back / cancel) stops polling; nothing is adopted
 * afterwards. The phases live in `createDeviceLoginFlow`.
 */
export function DeviceLoginScreen({
  client,
  initialCode = null,
  initialServer = null,
  isFocused = true,
  currentServer,
  adoptServer,
  probeServer,
  createClient,
  onBack,
  adopt,
}: DeviceLoginScreenProps) {
  const { t } = useTranslation();
  const { width, height } = useWindowDimensions();
  const compactLandscape = isCompactLandscape(width, height);
  const frameEdge = scannerFrameSize(width, height);
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [isAppActive, setIsAppActive] = useState(AppState.currentState === "active");
  const [isRequestingPermission, setIsRequestingPermission] = useState(false);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState<ScannerFrameSize | null>(null);
  const [facing, setFacing] = useState<CameraType>("back");
  const [cameraKey, setCameraKey] = useState(0);
  const [cameraReady, setCameraReady] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const [flow] = useState(() =>
    createDeviceLoginFlow({
      client,
      adopt,
      initialCode,
      initialServer,
      currentServer,
      adoptServer,
      probeServer,
      createClient,
      formatServerError: (outcome: DeviceLoginServerProbeFailure) =>
        outcome.kind === "badStatus"
          ? t(
              "That server answered with HTTP {{status}} — it doesn't look like a TeamClu Cloud API.",
              { status: outcome.status },
            )
          : t("Can't reach that server: {{reason}}", { reason: outcome.reason }),
      deviceLabel: deviceLoginLabel(),
    }),
  );
  const phase = useSyncExternalStore(flow.subscribe, flow.getPhase, flow.getPhase);

  const linkTargetServer =
    phase.kind === "confirmLink" &&
    phase.server &&
    phase.server !== normalizeDeviceLoginServer(currentServer?.())
      ? displayDeviceLoginServer(phase.server)
      : null;

  useEffect(() => () => flow.dispose(), [flow]);

  // Refresh camera permission and cleanly pause/remount CameraView when the
  // app leaves and returns to the foreground (e.g. after toggling permission
  // in Android/iOS Settings).
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      const active = nextState === "active";
      setIsAppActive(active);
      if (active) {
        void getPermission().catch(() => {});
      } else {
        setCameraReady(false);
      }
    });
    return () => subscription.remove();
  }, [getPermission]);

  useEffect(() => {
    if (!isFocused) {
      setCameraReady(false);
    }
  }, [isFocused]);

  const cancel = () => {
    flow.dispose();
    onBack();
  };

  const onBarcodeScanned = (result: BarcodeScanningResult) => {
    flow.scanned(result.data);
  };

  const handleScannerLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.floor(event.nativeEvent.layout.width);
    const height = Math.floor(event.nativeEvent.layout.height);
    if (width <= 0 || height <= 0) return;
    setFrameSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height },
    );
  }, []);

  const handleAllowCamera = useCallback(async () => {
    if (isRequestingPermission) return;
    setIsRequestingPermission(true);
    setPermissionError(null);
    try {
      const result = await requestDeviceLoginCameraPermission({
        permission,
        requestCameraPermission: requestPermission,
        getCameraPermission: getPermission,
        openSettings: () => Linking.openSettings(),
        requestAndroidFallback:
          Platform.OS === "android"
            ? async () => {
                const granted = await PermissionsAndroid.request(
                  PermissionsAndroid.PERMISSIONS.CAMERA,
                );
                return granted === PermissionsAndroid.RESULTS.GRANTED;
              }
            : undefined,
      });
      if (result.kind === "failed") {
        setPermissionError(result.message || t("Couldn't open the camera."));
      }
    } finally {
      setIsRequestingPermission(false);
    }
  }, [getPermission, isRequestingPermission, permission, requestPermission, t]);

  const handleCameraMountError = useCallback(
    (event: CameraMountError) => {
      const reason = event?.message?.trim() || "";
      captureCameraMountError(reason || "unknown", {
        facing,
        platform: Platform.OS,
        deviceLabel: deviceLoginLabel(),
      });
      setCameraReady(false);
      setMountError(reason || t("Couldn't open the camera."));
    },
    [facing, t],
  );

  const retryCamera = useCallback(() => {
    setMountError(null);
    setCameraReady(false);
    setCameraKey((k) => k + 1);
  }, []);

  const switchCameraFacing = useCallback(() => {
    setMountError(null);
    setCameraReady(false);
    setFacing((prev) => (prev === "back" ? "front" : "back"));
    setCameraKey((k) => k + 1);
  }, []);

  const cameraState = resolveDeviceLoginCameraState({
    permission,
    mountError,
    isFocused,
    isAppActive,
    frameSize,
  });

  const outcomeMessage = (outcome: DeviceLoginEndedOutcome) => {
    switch (outcome.kind) {
      case "denied":
        return t("The desktop declined this sign-in.");
      case "expired":
        return t("The QR code has expired. Open it again on your computer.");
      case "failed":
        return outcome.message || t("Sign-in failed. Please try again.");
    }
  };

  const isAndroid = Platform.OS === "android";

  return (
    <View style={styles.screen}>
      <Pressable
        accessibilityLabel={t("Back")}
        accessibilityRole="button"
        hitSlop={12}
        onPress={cancel}
        style={({ pressed }) => [styles.backButton, pressed && styles.pressed]}
      >
        <Ionicons color={colors.onyx} name="chevron-back" size={26} />
      </Pressable>

      <ScrollView
        bounces={false}
        contentContainerStyle={[
          styles.content,
          compactLandscape && styles.contentLandscape,
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.header, compactLandscape && styles.headerLandscape]}>
          <Text style={[styles.title, compactLandscape && styles.titleLandscape]}>
            {t("Scan to sign in")}
          </Text>
          <Text style={styles.subtitle}>
            {t("On your computer, click the QR code next to your name in the avatar menu, then scan it with your phone.")}
          </Text>
        </View>

        <View style={compactLandscape ? styles.bodyLandscape : styles.bodyPortrait}>
        {phase.kind === "scanning" ? (
          cameraState.kind === "loadingPermission" ? (
            <View style={styles.card}>
              <ActivityIndicator color={colors.cinnabar} />
              <Text style={styles.body}>{t("Checking camera permission…")}</Text>
            </View>
          ) : cameraState.kind === "needsPermission" ? (
            <View style={styles.card}>
              <Text style={styles.body}>
                {!cameraState.canAskAgain
                  ? t("Camera access is off. Turn it on in Settings to scan the QR code.")
                  : t("TeamClu needs the camera to scan the QR code.")}
              </Text>
              {permissionError ? <Text style={styles.error}>{permissionError}</Text> : null}
              <Pressable
                accessibilityRole="button"
                disabled={isRequestingPermission}
                onPress={() => {
                  void handleAllowCamera();
                }}
                style={({ pressed }) => [
                  styles.primaryButton,
                  (pressed || isRequestingPermission) && styles.pressed,
                ]}
                testID="deviceLogin.allowCamera"
              >
                <Text style={styles.primaryButtonLabel}>
                  {!cameraState.canAskAgain ? t("Open Settings") : t("Allow camera")}
                </Text>
              </Pressable>
            </View>
          ) : cameraState.kind === "mountError" ? (
            <View style={styles.card} testID="deviceLogin.mountError">
              <Text style={styles.cardTitle}>{t("Couldn't open the camera.")}</Text>
              <Text style={styles.body}>{cameraState.message}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={retryCamera}
                style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}
                testID="deviceLogin.retryCamera"
              >
                <Text style={styles.primaryButtonLabel}>{t("Retry")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={switchCameraFacing}
                style={({ pressed }) => [styles.linkButton, pressed && styles.pressed]}
                testID="deviceLogin.switchCamera"
              >
                <Text style={styles.linkText}>{t("Switch camera")}</Text>
              </Pressable>
            </View>
          ) : (
            // Android's CameraX PreviewView uses a SurfaceView (PERFORMANCE
            // mode) behind the window. Putting borderRadius + overflow:"hidden"
            // + an opaque background on its wrapper breaks SurfaceView
            // compositing on Android 15 / Fabric / Mali GPUs (rendering a solid
            // black box). Keep the Android wrapper transparent and unclipped,
            // and mount CameraView only after onLayout provides concrete pixel
            // dimensions so PreviewView never lays out its SurfaceView at 0×0.
            <View
              onLayout={handleScannerLayout}
              style={[
                styles.scannerFrame,
                isAndroid ? styles.scannerFrameAndroid : styles.scannerFrameIos,
                { height: frameEdge, width: frameEdge },
              ]}
              testID="deviceLogin.scanner"
            >
              {cameraState.shouldMountCamera && frameSize ? (
                <CameraView
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  facing={facing}
                  key={`${facing}-${cameraKey}`}
                  onBarcodeScanned={onBarcodeScanned}
                  onCameraReady={() => setCameraReady(true)}
                  onMountError={handleCameraMountError}
                  style={
                    isAndroid
                      ? { height: frameSize.height, width: frameSize.width }
                      : StyleSheet.absoluteFill
                  }
                />
              ) : null}

              <View pointerEvents="none" style={styles.scannerOverlay}>
                <View style={[styles.corner, styles.cornerTopLeft]} />
                <View style={[styles.corner, styles.cornerTopRight]} />
                <View style={[styles.corner, styles.cornerBottomLeft]} />
                <View style={[styles.corner, styles.cornerBottomRight]} />
                {!cameraReady ? <ActivityIndicator color={colors.cinnabar} /> : null}
              </View>
            </View>
          )
        ) : null}

        {phase.kind === "scanning" && phase.notice === "notDeviceLoginCode" ? (
          <Text style={styles.error}>{t("This isn't a TeamClu sign-in code.")}</Text>
        ) : null}

        {phase.kind === "confirmLink" ? (
          <View style={styles.card} testID="deviceLogin.confirmLink">
            <Text style={styles.cardTitle}>{t("Sign in with a link?")}</Text>
            <Text style={styles.body}>
              {t("Only continue if you opened the \"Sign in on your phone\" QR code on your own computer.")}
            </Text>
            {linkTargetServer ? (
              <View style={styles.serverBanner} testID="deviceLogin.confirmLink.server">
                <Ionicons color={colors.cinnabar} name="globe-outline" size={16} />
                <Text style={styles.serverBannerText}>
                  {t("This will switch the server to {{server}}.", { server: linkTargetServer })}
                </Text>
              </View>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={flow.confirmLink}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}
              testID="deviceLogin.confirmLink.continue"
            >
              <Text style={styles.primaryButtonLabel}>{t("Continue")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={cancel}
              style={({ pressed }) => [styles.linkButton, pressed && styles.pressed]}
              testID="deviceLogin.confirmLink.cancel"
            >
              <Text style={styles.linkText}>{t("Cancel")}</Text>
            </Pressable>
          </View>
        ) : null}

        {phase.kind === "claiming" || phase.kind === "signingIn" ? (
          <View style={styles.card}>
            <ActivityIndicator color={colors.cinnabar} />
            <Text style={styles.body}>
              {phase.kind === "claiming" ? t("Checking the QR code…") : t("Signing in…")}
            </Text>
          </View>
        ) : null}

        {phase.kind === "waiting" ? (
          <View style={styles.card} testID="deviceLogin.waiting">
            <ActivityIndicator color={colors.cinnabar} />
            <Text style={styles.cardTitle}>{t("Confirm the sign-in on your computer")}</Text>
            <Text
              accessibilityLabel={phase.claim.matchCode.split("").join(" ")}
              style={styles.matchCode}
              testID="deviceLogin.matchCode"
            >
              {phase.claim.matchCode}
            </Text>
            <Text style={styles.body}>{t("Enter this number on your computer to confirm the sign-in")}</Text>
            {[phase.claim.displayName, phase.claim.orgName].some(Boolean) ? (
              <Text style={styles.body}>
                {[phase.claim.displayName, phase.claim.orgName].filter(Boolean).join(" · ")}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={cancel}
              style={({ pressed }) => [styles.linkButton, pressed && styles.pressed]}
              testID="deviceLogin.cancel"
            >
              <Text style={styles.linkText}>{t("Cancel")}</Text>
            </Pressable>
          </View>
        ) : null}

        {phase.kind === "ended" ? (
          <View style={styles.card} testID="deviceLogin.ended">
            <Text style={styles.cardTitle}>{outcomeMessage(phase.outcome)}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={flow.scanAgain}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}
            >
              <Text style={styles.primaryButtonLabel}>{t("Scan again")}</Text>
            </Pressable>
          </View>
        ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

const CORNER_SIZE = 24;
const CORNER_WIDTH = 3;

const styles = StyleSheet.create({
  backButton: {
    left: spacing.md,
    padding: spacing.xs,
    position: "absolute",
    top: spacing.sm,
    zIndex: 10,
  },
  body: {
    color: colors.basalt,
    fontFamily: typography.sans.fontFamily,
    fontSize: 15,
    lineHeight: 21,
    textAlign: "center",
  },
  bodyLandscape: {
    alignItems: "center",
    flex: 1,
    gap: 12,
    justifyContent: "center",
  },
  bodyPortrait: {
    gap: 16,
  },
  card: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: 18,
    borderWidth: 1,
    gap: 14,
    padding: 20,
    width: "100%",
  },
  cardTitle: {
    color: colors.onyx,
    fontFamily: typography.sans.fontFamily,
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
  },
  content: {
    flexGrow: 1,
    gap: 24,
    paddingBottom: 36,
    paddingHorizontal: 24,
    paddingTop: 72,
  },
  contentLandscape: {
    alignItems: "center",
    flexDirection: "row",
    gap: 24,
    paddingBottom: 20,
    paddingHorizontal: 24,
    paddingTop: 48,
  },
  corner: {
    borderColor: colors.cinnabar,
    height: CORNER_SIZE,
    position: "absolute",
    width: CORNER_SIZE,
  },
  cornerBottomLeft: {
    borderBottomWidth: CORNER_WIDTH,
    borderLeftWidth: CORNER_WIDTH,
    bottom: 10,
    left: 10,
  },
  cornerBottomRight: {
    borderBottomWidth: CORNER_WIDTH,
    borderRightWidth: CORNER_WIDTH,
    bottom: 10,
    right: 10,
  },
  cornerTopLeft: {
    borderLeftWidth: CORNER_WIDTH,
    borderTopWidth: CORNER_WIDTH,
    left: 10,
    top: 10,
  },
  cornerTopRight: {
    borderRightWidth: CORNER_WIDTH,
    borderTopWidth: CORNER_WIDTH,
    right: 10,
    top: 10,
  },
  error: {
    color: colors.cinnabarDeep,
    fontFamily: typography.sans.fontFamily,
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
  },
  header: {
    gap: 10,
  },
  headerLandscape: {
    flex: 1,
  },
  linkButton: {
    paddingVertical: 6,
  },
  linkText: {
    color: colors.cinnabarDeep,
    fontFamily: typography.sans.fontFamily,
    fontSize: 15,
    fontWeight: "500",
  },
  matchCode: {
    color: colors.onyx,
    fontFamily: typography.serif.fontFamily,
    fontSize: 64,
    fontVariant: ["tabular-nums"],
    fontWeight: "400",
    letterSpacing: 12,
    lineHeight: 72,
    textAlign: "center",
  },
  pressed: {
    opacity: 0.85,
  },
  primaryButton: {
    alignItems: "center",
    alignSelf: "stretch",
    backgroundColor: colors.cinnabar,
    borderRadius: 18,
    paddingVertical: 15,
  },
  primaryButtonLabel: {
    color: "#FFFFFF",
    fontFamily: typography.sans.fontFamily,
    fontSize: 17,
    fontWeight: "600",
  },
  scannerFrame: {
    alignSelf: "center",
  },
  scannerFrameAndroid: {
    backgroundColor: "transparent",
  },
  scannerFrameIos: {
    backgroundColor: colors.onyx,
    borderRadius: 18,
    overflow: "hidden",
  },
  scannerOverlay: {
    alignItems: "center",
    backgroundColor: "transparent",
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  serverBanner: {
    alignItems: "center",
    alignSelf: "stretch",
    backgroundColor: colors.pebble,
    borderRadius: radii.card,
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  serverBannerText: {
    color: colors.onyx,
    flex: 1,
    fontFamily: typography.sans.fontFamily,
    fontSize: 13,
    lineHeight: 18,
  },
  subtitle: {
    color: colors.basalt,
    fontFamily: typography.sans.fontFamily,
    fontSize: 17,
    lineHeight: 23,
  },
  title: {
    color: colors.onyx,
    fontFamily: typography.serif.fontFamily,
    fontSize: 38,
    fontWeight: "400",
    letterSpacing: -0.5,
    lineHeight: 44,
  },
  titleLandscape: {
    fontSize: 30,
    lineHeight: 36,
  },
});
