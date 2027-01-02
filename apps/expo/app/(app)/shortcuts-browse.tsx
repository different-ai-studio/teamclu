import { Ionicons } from "@expo/vector-icons";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { useOnboarding } from "../_layout";
import { createConfiguredShortcutsApi } from "../../src/features/shortcuts/api-provider";
import { isWebUrl, openShortcutTarget } from "../../src/features/shortcuts/shortcut-target";
import type { Shortcut } from "../../src/features/shortcuts/shortcut-types";
import {
  ShortcutTreeSections,
  hasRootShortcuts,
} from "../../src/features/shortcuts/ShortcutTree";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { createShortcutRowsCache } from "../../src/lib/db/team-cache";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../src/ui/GlassHeader";
import { HeaderBackButton } from "../../src/ui/HeaderBackButton";
import { colors, spacing, typography } from "../../src/ui/theme";

// Module-scoped: one cache handle for the app, not one per render.
const shortcutsCache = createShortcutRowsCache();

export type ShortcutsBrowsePaneProps = {
  embedded?: boolean;
  leftButton?: ReactNode;
  onOpenLink?: (link: { url: string; title: string }) => void;
  onSelectSession?: (sessionId: string) => void;
};

/**
 * 快捷方式, reached from the nav drawer's 更多 group: the Personal / Team tree
 * that used to be the drawer's whole body. Edit hands off to the existing
 * `/(app)/shortcuts` editor; coming back reloads.
 */
export default function ShortcutsBrowseRoute() {
  return <ShortcutsBrowsePane />;
}

export function ShortcutsBrowsePane({
  embedded = false,
  leftButton,
  onOpenLink,
  onSelectSession,
}: ShortcutsBrowsePaneProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const { state } = useOnboarding();
  const teamId = state.currentTeam?.id ?? "";
  const [shortcuts, setShortcuts] = useState<Shortcut[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paintedCache = useRef(false);

  const load = useCallback(async () => {
    if (!teamId) {
      setIsLoading(false);
      return;
    }
    // Paint last-known shortcuts first, as the editor does.
    if (!paintedCache.current) {
      paintedCache.current = true;
      const cached = await shortcutsCache.load(teamId);
      if (cached) {
        setShortcuts(cached);
        setIsLoading(false);
      }
    }
    try {
      const rows = await createConfiguredShortcutsApi(cloudAuth).listShortcuts(teamId);
      setShortcuts(rows);
      setError(null);
      void shortcutsCache.save(teamId, rows);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Couldn't load shortcuts."));
    } finally {
      setIsLoading(false);
    }
  }, [t, teamId]);

  // Focus, not mount: returning from the editor shows its renames and deletes.
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const refresh = () => {
    setIsRefreshing(true);
    void load().finally(() => setIsRefreshing(false));
  };

  const isEmpty = !hasRootShortcuts(shortcuts);

  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {leftButton ?? (embedded ? null : <HeaderBackButton onPress={() => router.back()} />)}
        </View>
        <Text style={styles.headerTitle}>{t("Shortcuts", { context: "nav" })}</Text>
        <Pressable
          accessibilityLabel={t("Edit shortcuts")}
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => router.push("/(app)/shortcuts")}
          style={styles.headerSlot}
        >
          <Text style={styles.headerAction}>{t("Edit")}</Text>
        </Pressable>
      </GlassHeader>

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            onRefresh={refresh}
            progressViewOffset={GLASS_HEADER_HEIGHT}
            refreshing={isRefreshing}
            tintColor={colors.slate}
          />
        }
      >
        {isLoading && isEmpty ? (
          <View style={styles.emptyState}>
            <ActivityIndicator color={colors.basalt} />
          </View>
        ) : isEmpty ? (
          <View style={styles.emptyState}>
            <Ionicons color={colors.basalt} name="star-outline" size={40} />
            <Text style={styles.emptyTitle}>{t("No Shortcuts")}</Text>
            <Text style={styles.emptyBody}>
              {t("Shortcuts you or your team create will appear here.")}
            </Text>
          </View>
        ) : (
          <ShortcutTreeSections
            onOpen={(shortcut) => {
              if (embedded && shortcut.target) {
                if (shortcut.nodeType === "session" && onSelectSession) {
                  onSelectSession(shortcut.target);
                  return;
                }
                if (
                  (shortcut.nodeType === "url" || shortcut.nodeType === "external") &&
                  isWebUrl(shortcut.target) &&
                  onOpenLink
                ) {
                  onOpenLink({ url: shortcut.target, title: shortcut.label });
                  return;
                }
              }
              void openShortcutTarget(shortcut, { push: router.push });
            }}
            shortcuts={shortcuts}
          />
        )}
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: spacing.lg,
    paddingBottom: spacing.xxxl,
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  emptyBody: {
    color: colors.basalt,
    paddingHorizontal: 16,
    textAlign: "center",
    ...typography.secondaryBody,
  },
  emptyState: {
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: 24,
    paddingTop: 56,
  },
  emptyTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
    fontSize: 17,
    fontWeight: "600",
  },
  errorText: {
    color: colors.slate,
    paddingHorizontal: 20,
    ...typography.caption,
  },
  headerAction: {
    color: colors.onyx,
    ...typography.body,
    fontWeight: "600",
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  headerTitle: {
    color: colors.onyx,
    ...typography.sectionTitle,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
});
