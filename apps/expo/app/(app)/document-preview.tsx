import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import Markdown from "react-native-markdown-display";
import { WebView } from "react-native-webview";

import { useOnboarding } from "../_layout";
import {
  fetchTeamDocument,
  openWithAndroidViewer,
  type FetchedDocument,
} from "../../src/features/documents/document-file";
import {
  createTeamDocumentsApi,
  documentFileKind,
  fileNameFromPath,
} from "../../src/features/documents/team-documents-api";
import { buildMarkdownStyles } from "../../src/features/sessions/components/markdown-styles";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { CloudApiError, cloudAccessToken } from "../../src/lib/cloud-api/client";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../src/ui/GlassHeader";
import { HeaderBackButton } from "../../src/ui/HeaderBackButton";
import { colors, hai, radii, spacing, typography } from "../../src/ui/theme";

const documentMarkdown = buildMarkdownStyles({
  base: { fontFamily: typography.sans.fontFamily, fontSize: 15, lineHeight: 23 },
  text: colors.onyx,
  surface: hai.pebble,
  rule: colors.hairlineStrong,
  link: hai.cinnabar,
  hairline: StyleSheet.hairlineWidth,
});

type Phase =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; file: FetchedDocument };

export type DocumentPreviewPaneProps = {
  path: string;
  name?: string;
  embedded?: boolean;
};

/**
 * One team file. Markdown and plain text render here; a legacy encrypted blob
 * says so; anything else goes to the system — an in-app WebView on iOS (it
 * previews PDF, images and Office files), the installed viewer app on Android.
 */
export default function DocumentPreviewRoute() {
  const params = useLocalSearchParams<{ path?: string; name?: string }>();
  const path = typeof params.path === "string" ? params.path : "";
  const name = typeof params.name === "string" ? params.name : undefined;
  return <DocumentPreviewPane name={name} path={path} />;
}

export function DocumentPreviewPane({
  path,
  name: rawName,
  embedded = false,
}: DocumentPreviewPaneProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const { state } = useOnboarding();
  const teamId = state.currentTeam?.id ?? "";
  const name = rawName && rawName.length > 0 ? rawName : fileNameFromPath(path);

  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!teamId || !path) {
      setPhase({ kind: "error", message: t("This file is not available.") });
      return;
    }
    let cancelled = false;
    setPhase({ kind: "loading" });
    void (async () => {
      try {
        const file = await fetchTeamDocument({
          api: createTeamDocumentsApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
          teamId,
          path,
        });
        if (cancelled) return;
        setPhase({ kind: "ready", file });
        if (Platform.OS === "android" && !file.legacyEncrypted && file.text === null) {
          // Nothing to draw here on Android; go straight to the viewer app.
          openWithAndroidViewer(file.uri, file.name).catch(() => {
            // The screen keeps an "Open with…" button for another try.
          });
        }
      } catch (err) {
        if (cancelled) return;
        const message =
          err instanceof CloudApiError && err.status === 404
            ? t("This file is not available.")
            : err instanceof Error
              ? err.message
              : t("Couldn't open file.");
        setPhase({ kind: "error", message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt, path, t, teamId]);

  const share = useCallback(() => {
    if (phase.kind !== "ready") return;
    void Share.share({ url: phase.file.uri, title: phase.file.name }).catch(() => {
      // Dismissed or unavailable.
    });
  }, [phase]);

  const ready = phase.kind === "ready" ? phase.file : null;
  // iOS shares the file itself; Android's Share takes text only, so it gets the viewer button instead.
  const canShare = Platform.OS === "ios" && ready !== null && !ready.legacyEncrypted;

  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {embedded ? null : <HeaderBackButton onPress={() => router.back()} />}
        </View>
        <Text numberOfLines={1} style={styles.headerTitle}>
          {name}
        </Text>
        {canShare ? (
          <Pressable
            accessibilityLabel={t("Share")}
            accessibilityRole="button"
            hitSlop={8}
            onPress={share}
            style={styles.headerSlot}
          >
            <Ionicons color={colors.onyx} name="share-outline" size={22} />
          </Pressable>
        ) : (
          <View style={styles.headerSlot} />
        )}
      </GlassHeader>

      {phase.kind === "loading" ? (
        <View style={styles.centered}>
          <ActivityIndicator color={colors.slate} />
          <Text style={styles.stateBody}>{t("Downloading…")}</Text>
        </View>
      ) : phase.kind === "error" ? (
        <View style={styles.centered}>
          <Text style={styles.stateTitle}>{t("Couldn't open file.")}</Text>
          <Text style={styles.stateBody}>{phase.message}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setAttempt((value) => value + 1)}
            style={({ pressed }) => [styles.button, pressed ? styles.buttonPressed : null]}
          >
            <Text style={styles.buttonText}>{t("Retry")}</Text>
          </Pressable>
        </View>
      ) : phase.file.legacyEncrypted ? (
        <View style={styles.centered}>
          <Ionicons color={colors.basalt} name="lock-closed-outline" size={36} />
          <Text style={styles.stateBody}>
            {t("This file uses the old encrypted format. Open it in the desktop app.")}
          </Text>
        </View>
      ) : phase.file.text !== null ? (
        <ScrollView contentContainerStyle={styles.textContent}>
          {documentFileKind(phase.file.name) === "markdown" ? (
            <Markdown style={documentMarkdown}>{phase.file.text}</Markdown>
          ) : (
            <Text selectable style={styles.plainText}>
              {phase.file.text}
            </Text>
          )}
          {phase.file.textTruncated ? (
            <Text style={styles.footnote}>
              {t("This file is long; only the beginning is shown.")}
            </Text>
          ) : null}
        </ScrollView>
      ) : Platform.OS === "ios" ? (
        <WebView
          allowingReadAccessToURL={phase.file.directoryUri}
          originWhitelist={["*"]}
          source={{ uri: phase.file.uri }}
          style={styles.webview}
        />
      ) : (
        <View style={styles.centered}>
          <Ionicons color={colors.basalt} name="document-outline" size={36} />
          <Text style={styles.stateBody}>{phase.file.name}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              openWithAndroidViewer(phase.file.uri, phase.file.name).catch(() => {
                setPhase({
                  kind: "error",
                  message: t("No app on this device can open this file."),
                });
              });
            }}
            style={({ pressed }) => [styles.button, pressed ? styles.buttonPressed : null]}
          >
            <Text style={styles.buttonText}>{t("Open with…")}</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  button: {
    backgroundColor: colors.onyx,
    borderRadius: radii.button,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
  },
  buttonPressed: {
    opacity: 0.8,
  },
  buttonText: {
    color: hai.paper,
    ...typography.body,
    fontWeight: "600",
  },
  centered: {
    alignItems: "center",
    flex: 1,
    gap: spacing.sm,
    justifyContent: "center",
    paddingHorizontal: spacing.xxl,
    paddingTop: GLASS_HEADER_HEIGHT,
  },
  footnote: {
    color: colors.slate,
    marginTop: spacing.lg,
    ...typography.caption,
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  headerTitle: {
    color: colors.onyx,
    flexShrink: 1,
    paddingHorizontal: spacing.sm,
    ...typography.sectionTitle,
  },
  plainText: {
    color: colors.onyx,
    fontFamily: typography.mono.fontFamily,
    fontSize: 13,
    lineHeight: 20,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  stateBody: {
    color: colors.basalt,
    textAlign: "center",
    ...typography.secondaryBody,
  },
  stateTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
    fontSize: 16,
  },
  textContent: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  webview: {
    backgroundColor: colors.mist,
    flex: 1,
    marginTop: GLASS_HEADER_HEIGHT,
  },
});
