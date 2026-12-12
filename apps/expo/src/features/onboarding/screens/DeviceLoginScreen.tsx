import { Ionicons } from "@expo/vector-icons";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { useEffect, useState, useSyncExternalStore } from "react";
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
  createDeviceLoginFlow,
  type DeviceLoginClient,
  type DeviceLoginEndedOutcome,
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

type DeviceLoginScreenProps = {
  client: DeviceLoginClient;
  /**
   * From a `…/device-login?code=…` link (deep link or the landing page's
   * 打开 App button). Asks for confirmation before claiming — a link may have
   * been planted by someone else.
   */
  initialCode?: string | null;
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
export function DeviceLoginScreen({ client, initialCode = null, onBack, adopt }: DeviceLoginScreenProps) {
  const { t } = useTranslation();
  const [permission, requestPermission] = useCameraPermissions();
  const [flow] = useState(() =>
    createDeviceLoginFlow({ client, adopt, initialCode, deviceLabel: deviceLoginLabel() }),
  );
  const phase = useSyncExternalStore(flow.subscribe, flow.getPhase, flow.getPhase);

  useEffect(() => () => flow.dispose(), [flow]);

  const cancel = () => {
    flow.dispose();
    onBack();
  };

  const onBarcodeScanned = (result: BarcodeScanningResult) => {
    flow.scanned(result.data);
  };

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
                onBarcodeScanned={onBarcodeScanned}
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

        {phase.kind === "scanning" && phase.notice === "notDeviceLoginCode" ? (
          <Text style={styles.error}>{t("This isn't a TeamClu sign-in code.")}</Text>
        ) : null}

        {phase.kind === "confirmLink" ? (
          <View style={styles.card} testID="deviceLogin.confirmLink">
            <Text style={styles.cardTitle}>{t("Sign in with a link?")}</Text>
            <Text style={styles.body}>
              {t("Only continue if you opened the \"Sign in on your phone\" QR code on your own computer.")}
            </Text>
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
