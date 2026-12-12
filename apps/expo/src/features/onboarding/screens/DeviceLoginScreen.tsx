import { Ionicons } from "@expo/vector-icons";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { colors, spacing, typography } from "../../../ui/theme";
import {
  parseDeviceLoginCode,
  runDeviceLogin,
  type DeviceLoginClaim,
  type DeviceLoginClient,
  type DeviceLoginOutcome,
} from "../device-login";

/** Shown to the desktop when it asks the user to confirm ("iPhone", "Pixel 8"). */
export function deviceLoginLabel(): string {
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  if (Platform.OS === "android") {
    const model = (Platform.constants as { Model?: unknown }).Model;
    return typeof model === "string" && model.trim() ? model.trim() : "Android";
  }
  return "Phone";
}

type Phase =
  | { kind: "scanning"; notice: string | null }
  | { kind: "claiming" }
  | { kind: "waiting"; claim: DeviceLoginClaim }
  | { kind: "signingIn" }
  | { kind: "ended"; outcome: Exclude<DeviceLoginOutcome, { kind: "signedIn" | "cancelled" }> };

type DeviceLoginScreenProps = {
  client: DeviceLoginClient;
  /** From a `…://device-login?code=…` deep link: skip the scanner. */
  initialCode?: string | null;
  onBack: () => void;
  /** Adopts the approved session (onboarding controller `signInWithDeviceLogin`). */
  adopt: (refreshToken: string) => Promise<void>;
};

/**
 * 扫码登录 (#2322). Scan the QR code the signed-in desktop shows, wait for the
 * desktop to confirm, and land signed in as the same account. Leaving the
 * screen (back / cancel) stops polling; nothing is adopted afterwards.
 */
export function DeviceLoginScreen({ client, initialCode = null, onBack, adopt }: DeviceLoginScreenProps) {
  const { t } = useTranslation();
  const [permission, requestPermission] = useCameraPermissions();
  const [phase, setPhase] = useState<Phase>(
    initialCode ? { kind: "claiming" } : { kind: "scanning", notice: null },
  );
  // Bumped on every start and on cancel, so a superseded run goes quiet.
  const runRef = useRef(0);
  const lastRejectedRef = useRef<string | null>(null);
  // The scanner reports the same code many times a second; a one-time code
  // must be claimed once, before the phase change has re-rendered.
  const startedRef = useRef(false);

  const start = useCallback(
    (code: string) => {
      startedRef.current = true;
      const run = ++runRef.current;
      const isCancelled = () => runRef.current !== run;
      setPhase({ kind: "claiming" });
      void runDeviceLogin({
        client,
        code,
        deviceLabel: deviceLoginLabel(),
        isCancelled,
        onClaimed: (claim) => {
          if (!isCancelled()) setPhase({ kind: "waiting", claim });
        },
        adopt: async (refreshToken) => {
          if (!isCancelled()) setPhase({ kind: "signingIn" });
          // On success the onboarding route leaves `needsAuth` and the route
          // file redirects away from this screen.
          await adopt(refreshToken);
        },
      }).then((outcome) => {
        if (isCancelled() || outcome.kind === "signedIn" || outcome.kind === "cancelled") return;
        setPhase({ kind: "ended", outcome });
      });
    },
    [adopt, client],
  );

  useEffect(() => {
    if (initialCode) start(initialCode);
    return () => {
      runRef.current += 1;
    };
  }, [initialCode, start]);

  const cancel = () => {
    runRef.current += 1;
    onBack();
  };

  const scanAgain = () => {
    runRef.current += 1;
    lastRejectedRef.current = null;
    startedRef.current = false;
    setPhase({ kind: "scanning", notice: null });
  };

  const onBarcodeScanned = (result: BarcodeScanningResult) => {
    if (phase.kind !== "scanning" || startedRef.current) return;
    const code = parseDeviceLoginCode(result.data);
    if (code) {
      start(code);
      return;
    }
    // Some other QR code: say so once, keep scanning.
    if (lastRejectedRef.current === result.data) return;
    lastRejectedRef.current = result.data;
    setPhase({ kind: "scanning", notice: t("This isn't a TeamClu sign-in code.") });
  };

  const outcomeMessage = (outcome: Extract<Phase, { kind: "ended" }>["outcome"]) => {
    switch (outcome.kind) {
      case "denied":
        return t("The desktop declined this sign-in.");
      case "expired":
        return t("The QR code has expired. Open it again on your computer.");
      case "failed":
        return outcome.message || t("Sign-in failed. Please try again.");
    }
  };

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

      <View style={styles.content}>
        <View style={styles.header}>
          <Text style={styles.title}>{t("Scan to sign in")}</Text>
          <Text style={styles.subtitle}>
            {t("On your computer, click the QR code next to your name in the avatar menu, then scan it with your phone.")}
          </Text>
        </View>

        {phase.kind === "scanning" ? (
          permission?.granted ? (
            <View style={styles.scannerFrame} testID="deviceLogin.scanner">
              <CameraView
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                facing="back"
                onBarcodeScanned={startedRef.current ? undefined : onBarcodeScanned}
                style={StyleSheet.absoluteFill}
              />
            </View>
          ) : (
            <View style={styles.card}>
              <Text style={styles.body}>
                {permission && !permission.canAskAgain
                  ? t("Camera access is off. Turn it on in Settings to scan the QR code.")
                  : t("TeamClu needs the camera to scan the QR code.")}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (permission && !permission.canAskAgain) {
                    void Linking.openSettings();
                  } else {
                    void requestPermission();
                  }
                }}
                style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}
                testID="deviceLogin.allowCamera"
              >
                <Text style={styles.primaryButtonLabel}>
                  {permission && !permission.canAskAgain ? t("Open Settings") : t("Allow camera")}
                </Text>
              </Pressable>
            </View>
          )
        ) : null}

        {phase.kind === "scanning" && phase.notice ? (
          <Text style={styles.error}>{phase.notice}</Text>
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
              onPress={scanAgain}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}
            >
              <Text style={styles.primaryButtonLabel}>{t("Scan again")}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}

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
  card: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: 18,
    borderWidth: 1,
    gap: 14,
    padding: 20,
  },
  cardTitle: {
    color: colors.onyx,
    fontFamily: typography.sans.fontFamily,
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
  },
  content: {
    gap: 24,
    paddingBottom: 36,
    paddingHorizontal: 24,
    paddingTop: 72,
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
  linkButton: {
    paddingVertical: 6,
  },
  linkText: {
    color: colors.cinnabarDeep,
    fontFamily: typography.sans.fontFamily,
    fontSize: 15,
    fontWeight: "500",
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
    aspectRatio: 1,
    backgroundColor: colors.onyx,
    borderRadius: 18,
    overflow: "hidden",
    width: "100%",
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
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
});
