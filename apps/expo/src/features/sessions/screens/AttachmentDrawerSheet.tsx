import { Ionicons } from "@expo/vector-icons";
import * as Linking from "expo-linking";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";

import { Hairline } from "../../../ui/atoms/Hairline";
import { colors, hai, radii, spacing, typography } from "../../../ui/theme";
import { PressableScale } from "../../../ui/atoms/PressableScale";

type IconName = ComponentProps<typeof Ionicons>["name"];

export type AttachmentSource = "files" | "camera" | "photos";

/** A recent library photo, shown after the three source tiles. */
export type RecentPhoto = {
  id: string;
  /** Displayable (`file://`) URI. */
  uri: string;
  /** Pixel size, when the library reports one; used to cap the upload. */
  width?: number;
  height?: number;
};

export type PlusSheetQuickAction = {
  key: string;
  label: string;
  iconName: IconName;
  onPress: () => void;
};

export type AttachmentDrawerSheetProps = {
  errorMessage?: string | null;
  /** A pick is being handed off; tiles stop taking taps so nothing doubles. */
  busy?: boolean;
  onPickSource?: (source: AttachmentSource) => void;
  /** Most recent first. Empty without photo library access. */
  recentPhotos?: ReadonlyArray<RecentPhoto>;
  onPickRecentPhoto?: (photo: RecentPhoto) => void;
  /** The team shortcuts under the row: Add App, Invite Member. */
  quickActions?: ReadonlyArray<PlusSheetQuickAction>;
};

type SourceTile = {
  labelKey: string;
  iconName: IconName;
  source: AttachmentSource;
};

const SOURCES: SourceTile[] = [
  { source: "camera", labelKey: "Camera", iconName: "camera-outline" },
  { source: "photos", labelKey: "Album", iconName: "images-outline" },
  { source: "files", labelKey: "Files", iconName: "document-outline" },
];

export const PLUS_SHEET_TILE_SIZE = 84;

/**
 * The composer's `+` sheet, shared by the home bar and the session composer.
 * One row first — Camera / Album / Files, then the library's recent photos at
 * the same size, scrolling sideways — and the team shortcuts under it.
 */
export function AttachmentDrawerSheet({
  errorMessage,
  busy = false,
  onPickSource,
  recentPhotos = [],
  onPickRecentPhoto,
  quickActions = [],
}: AttachmentDrawerSheetProps) {
  const { t } = useTranslation();
  return (
    // The root is a scroll view on purpose. An iOS form sheet
    // (react-native-screens 4.26) looks for a scroll view among the screen's
    // first two subviews ("FormSheet with ScrollView expects at most 2
    // subviews"); with a plain View root holding a horizontal ScrollView and
    // the action card, the row was laid out but never drawn — Camera / Album /
    // Files and the recent photos left an empty band. A vertical root scroll
    // view is the one it finds, and the row inside still scrolls sideways.
    <ScrollView
      contentContainerStyle={styles.screenContent}
      style={styles.screen}
      testID="plusSheet"
    >
      <ScrollView
        contentContainerStyle={styles.row}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.rowScroll}
      >
        {SOURCES.map((tile) => (
          <PressableScale
            accessibilityLabel={t(tile.labelKey)}
            accessibilityRole="button"
            disabled={busy || !onPickSource}
            key={tile.source}
            onPress={() => onPickSource?.(tile.source)}
            style={[styles.tile, styles.sourceTile]}
            testID={`plusSheet.source.${tile.source}`}
          >
            <Ionicons color={colors.onyx} name={tile.iconName} size={24} />
            <Text style={styles.sourceLabel}>{t(tile.labelKey)}</Text>
          </PressableScale>
        ))}
        {recentPhotos.map((photo) => (
          <PressableScale
            accessibilityLabel={t("Photos")}
            accessibilityRole="button"
            disabled={busy || !onPickRecentPhoto}
            key={photo.id}
            onPress={() => onPickRecentPhoto?.(photo)}
            style={styles.tile}
            testID="plusSheet.recentPhoto"
          >
            <Image
              cachePolicy="memory"
              contentFit="cover"
              recyclingKey={photo.id}
              source={{ uri: photo.uri }}
              style={styles.photo}
              transition={120}
            />
          </PressableScale>
        ))}
      </ScrollView>

      {quickActions.length > 0 ? (
        <View style={styles.card}>
          {quickActions.map((action, index) => (
            <View key={action.key}>
              <Pressable
                accessibilityRole="button"
                onPress={action.onPress}
                style={({ pressed }) => [styles.actionRow, pressed ? styles.actionRowPressed : null]}
                testID={`plusSheet.action.${action.key}`}
              >
                <Ionicons color={colors.onyx} name={action.iconName} size={20} />
                <Text style={styles.actionLabel}>{action.label}</Text>
                <Ionicons color={colors.slate} name="chevron-forward" size={16} />
              </Pressable>
              {index < quickActions.length - 1 ? <Hairline /> : null}
            </View>
          ))}
        </View>
      ) : null}

      {errorMessage ? (
        <View style={styles.errorBlock}>
          <Text style={styles.errorText}>{errorMessage}</Text>
          {/permission/i.test(errorMessage) ? (
            <PressableScale
              accessibilityRole="button"
              onPress={() => {
                void Linking.openSettings();
              }}
              style={styles.openSettings}
            >
              <Text style={styles.openSettingsText}>{t("Open Settings")}</Text>
            </PressableScale>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  actionLabel: {
    color: colors.onyx,
    flex: 1,
    ...typography.body,
  },
  actionRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 14,
  },
  actionRowPressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: spacing.lg,
    overflow: "hidden",
  },
  errorBlock: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  errorText: {
    color: hai.cinnabarDeep,
    ...typography.caption,
  },
  openSettings: {
    alignItems: "center",
    alignSelf: "flex-start",
    backgroundColor: "rgba(184,75,54,0.10)",
    borderRadius: radii.button,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  openSettingsText: {
    color: hai.cinnabar,
    ...typography.caption,
    fontWeight: "700",
  },
  photo: {
    height: "100%",
    width: "100%",
  },
  row: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  rowScroll: {
    flexGrow: 0,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  screenContent: {
    gap: spacing.lg,
    paddingTop: spacing.xl,
  },
  sourceLabel: {
    color: colors.onyx,
    ...typography.caption,
  },
  sourceTile: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
    justifyContent: "center",
  },
  tile: {
    borderRadius: 16,
    height: PLUS_SHEET_TILE_SIZE,
    overflow: "hidden",
    width: PLUS_SHEET_TILE_SIZE,
  },
});

export default AttachmentDrawerSheet;
