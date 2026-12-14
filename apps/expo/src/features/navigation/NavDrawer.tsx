import { Ionicons } from "@expo/vector-icons";
import Constants from "expo-constants";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cachedMoreExpanded, loadMoreExpanded, saveMoreExpanded } from "./nav-drawer-prefs";
import { createConfiguredTeamAppsApi } from "../apps/team-apps-api";
import { cloudAuth } from "../../lib/auth/cloud-auth";
import { Hairline } from "../../ui/atoms/Hairline";
import { colors, hai, typography } from "../../ui/theme";

/**
 * Where a drawer row leads. The host maps each to a route; `sessions` is the
 * screen the drawer sits on, so it only closes.
 */
export type NavDestination =
  | "actors"
  | "skills"
  | "documents"
  | "apps"
  | "ideas"
  | "shortcuts"
  | "mcp"
  | "env";

export type NavDrawerProps = {
  isPresented: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  onNavigate: (destination: NavDestination) => void;
  teamId: string;
  profileName: string;
  profileSubtitle?: string | null;
  /** Whether the 应用 row is shown (bootstrap `features.apps`). */
  appsEnabled?: boolean;
};

const ANIMATION_DURATION = 240;

type IconName = React.ComponentProps<typeof Ionicons>["name"];

/**
 * Left-edge navigation drawer, laid out like the desktop sidebar
 * (`packages/app/src/components/sidebar/NavRail.tsx`):
 *   • Profile header
 *   • Primary rows — 会话 / 联系人 / 技能 / 文档 / 应用
 *   • A 更多 rule that folds 想法 / 快捷方式 / MCP / 密钥保险箱
 *   • Settings footer with the app version
 *
 * The slide, scrim and close-then-navigate timing are the old shortcuts
 * drawer's, unchanged. The sessions screen owns open/close state, so every
 * row closes the drawer first and hands the destination back to the host once
 * the slide has finished.
 */
export function NavDrawer({
  isPresented,
  onClose,
  onOpenSettings,
  onNavigate,
  teamId,
  profileName,
  profileSubtitle,
  appsEnabled = false,
}: NavDrawerProps) {
  const { t } = useTranslation();
  const { width: screenWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const drawerWidth = Math.min(360, screenWidth * 0.86);

  // Off-screen on the left when closed; slides to 0 when open.
  const translateX = useRef(new Animated.Value(-drawerWidth)).current;
  const backdrop = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(isPresented);

  useEffect(() => {
    if (isPresented) {
      setMounted(true);
      Animated.parallel([
        Animated.timing(translateX, {
          toValue: 0,
          duration: ANIMATION_DURATION,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(backdrop, {
          toValue: 1,
          duration: ANIMATION_DURATION,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(translateX, {
          toValue: -drawerWidth,
          duration: ANIMATION_DURATION,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(backdrop, {
          toValue: 0,
          duration: ANIMATION_DURATION,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) setMounted(false);
      });
    }
  }, [isPresented, drawerWidth, translateX, backdrop]);

  // Team apps count for the 应用 row's trailing number.
  const [appsCount, setAppsCount] = useState<number | null>(null);

  useEffect(() => {
    if (!isPresented || !teamId || !appsEnabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const apps = await createConfiguredTeamAppsApi(cloudAuth).listApps(teamId);
        if (!cancelled) setAppsCount(apps.length);
      } catch {
        // Keep whatever count we had; the row still opens the list.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPresented, teamId, appsEnabled]);

  // 更多 group, collapsed by default and remembered per device.
  //
  // These hooks must stay above the `mounted` early-return: when the drawer
  // was closed the component returned before reaching them, then opening it
  // added hooks mid-lifetime ("Rendered more hooks than during the previous
  // render").
  const [moreExpanded, setMoreExpanded] = useState(cachedMoreExpanded);
  useEffect(() => {
    let cancelled = false;
    void loadMoreExpanded().then((value) => {
      if (!cancelled) setMoreExpanded(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!mounted) return null;

  const handleSettings = () => {
    onClose();
    setTimeout(() => onOpenSettings(), ANIMATION_DURATION + 16);
  };

  const handleNavigate = (destination: NavDestination) => {
    onClose();
    setTimeout(() => onNavigate(destination), ANIMATION_DURATION + 16);
  };

  const toggleMore = () => {
    const next = !moreExpanded;
    setMoreExpanded(next);
    void saveMoreExpanded(next);
  };

  const appVersion = Constants.expoConfig?.version
    ? `v${Constants.expoConfig.version}`
    : null;

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Animated.View
        pointerEvents={isPresented ? "auto" : "none"}
        style={[
          styles.backdrop,
          {
            opacity: backdrop.interpolate({
              inputRange: [0, 1],
              outputRange: [0, 0.22],
            }),
          },
        ]}
      >
        <Pressable
          accessibilityLabel={t("Close menu")}
          accessibilityRole="button"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>

      <Animated.View
        pointerEvents={isPresented ? "auto" : "none"}
        style={[
          styles.drawer,
          {
            paddingTop: insets.top,
            transform: [{ translateX }],
            width: drawerWidth,
          },
        ]}
      >
        <ProfileHeader
          displayName={profileName}
          subtitle={profileSubtitle ?? null}
        />

        <ScrollView
          contentContainerStyle={styles.listContent}
          style={styles.list}
        >
          {/* 会话 is the screen underneath, so it is the active row and only closes. */}
          <NavRow active icon="chatbubbles-outline" label={t("Sessions")} onPress={onClose} />
          <NavRow
            icon="people-outline"
            label={t("Contacts")}
            onPress={() => handleNavigate("actors")}
          />
          <NavRow
            icon="sparkles-outline"
            label={t("Skills")}
            onPress={() => handleNavigate("skills")}
          />
          <NavRow
            icon="folder-open-outline"
            label={t("Documents")}
            onPress={() => handleNavigate("documents")}
          />
          {appsEnabled ? (
            <NavRow
              icon="grid-outline"
              label={t("Apps")}
              onPress={() => handleNavigate("apps")}
              trailing={appsCount ? String(appsCount) : null}
            />
          ) : null}

          {/* A rule with the label floated in it, as the desktop draws it: the
              line separates the everyday rows from the folded ones, and the
              chevron flipping is the only motion needed. */}
          <Pressable
            accessibilityLabel={t("More")}
            accessibilityRole="button"
            accessibilityState={{ expanded: moreExpanded }}
            hitSlop={4}
            onPress={toggleMore}
            style={styles.moreRule}
          >
            <View style={styles.moreLine} />
            <View style={styles.moreLabelGroup}>
              <Text style={styles.moreLabel}>{t("More")}</Text>
              <Ionicons
                color={colors.slate}
                name={moreExpanded ? "chevron-up" : "chevron-down"}
                size={11}
              />
            </View>
            <View style={styles.moreLine} />
          </Pressable>

          {moreExpanded ? (
            <>
              <NavRow
                icon="bulb-outline"
                label={t("Ideas")}
                onPress={() => handleNavigate("ideas")}
              />
              <NavRow
                icon="star-outline"
                label={t("Shortcuts", { context: "nav" })}
                onPress={() => handleNavigate("shortcuts")}
              />
              <NavRow
                icon="extension-puzzle-outline"
                label={t("MCP")}
                onPress={() => handleNavigate("mcp")}
              />
              <NavRow
                icon="key-outline"
                label={t("Key vault")}
                onPress={() => handleNavigate("env")}
              />
            </>
          ) : null}
        </ScrollView>

        <View style={styles.footer}>
          <Hairline />
          <Pressable
            accessibilityLabel={t("Settings")}
            accessibilityRole="button"
            onPress={handleSettings}
            style={({ pressed }) => [
              styles.footerRow,
              pressed ? styles.pressed : null,
              { paddingBottom: 14 + Math.max(insets.bottom - 4, 0) },
            ]}
          >
            <Ionicons
              color={colors.basalt}
              name="settings-outline"
              size={18}
              style={styles.footerIcon}
            />
            <Text style={styles.footerLabel}>{t("Settings")}</Text>
            <View style={styles.spacer} />
            {appVersion ? (
              <Text style={styles.trailing}>{appVersion}</Text>
            ) : null}
            <Ionicons
              color={colors.slate}
              name="chevron-forward"
              size={14}
            />
          </Pressable>
        </View>
      </Animated.View>
    </View>
  );
}

function NavRow({
  active = false,
  icon,
  label,
  onPress,
  trailing = null,
}: {
  active?: boolean;
  icon: IconName;
  label: string;
  onPress: () => void;
  trailing?: string | null;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={active ? { selected: true } : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.navRow,
        active ? styles.navRowActive : null,
        pressed && !active ? styles.pressed : null,
      ]}
    >
      <Ionicons
        color={active ? colors.onyx : colors.basalt}
        name={icon}
        size={18}
        style={styles.navIcon}
      />
      <Text
        numberOfLines={1}
        style={[styles.navLabel, active ? styles.navLabelActive : null]}
      >
        {label}
      </Text>
      <View style={styles.spacer} />
      {trailing ? <Text style={styles.trailing}>{trailing}</Text> : null}
      {active ? null : (
        <Ionicons color={colors.slate} name="chevron-forward" size={14} />
      )}
    </Pressable>
  );
}

function ProfileHeader({
  displayName,
  subtitle,
}: {
  displayName: string;
  subtitle: string | null;
}) {
  const initial = displayName.trim().charAt(0).toUpperCase() || "·";
  return (
    <View style={styles.profile}>
      <View style={styles.profileRow}>
        <View style={styles.avatar}>
          <Text style={styles.avatarText}>{initial}</Text>
        </View>
        <View style={styles.profileBody}>
          <Text numberOfLines={1} style={styles.profileName}>
            {displayName}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} style={styles.profileSubtitle}>
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>
      <Hairline style={styles.profileDivider} />
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    alignItems: "center",
    backgroundColor: hai.pebble,
    borderRadius: 22,
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  avatarText: {
    color: colors.onyx,
    fontSize: 17,
    fontWeight: "600",
  },
  backdrop: {
    backgroundColor: colors.onyx,
    bottom: 0,
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  drawer: {
    backgroundColor: colors.mist,
    borderRightColor: colors.hairline,
    borderRightWidth: StyleSheet.hairlineWidth,
    bottom: 0,
    left: 0,
    position: "absolute",
    top: 0,
  },
  footer: {
    backgroundColor: colors.mist,
  },
  footerIcon: {
    paddingLeft: 18,
    width: 36,
  },
  footerLabel: {
    color: colors.onyx,
    paddingLeft: 6,
    ...typography.body,
    fontSize: 15,
  },
  footerRow: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: 50,
    paddingRight: 18,
    paddingTop: 14,
  },
  list: {
    flex: 1,
  },
  listContent: {
    gap: 2,
    paddingBottom: 16,
    paddingTop: 10,
  },
  moreLabel: {
    color: colors.slate,
    fontFamily: typography.mono.fontFamily,
    fontSize: 10.5,
    fontWeight: "600",
    letterSpacing: 1,
    textTransform: "uppercase",
  },
  moreLabelGroup: {
    alignItems: "center",
    flexDirection: "row",
    gap: 4,
  },
  moreLine: {
    backgroundColor: colors.hairline,
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  moreRule: {
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
    marginTop: 8,
    minHeight: 36,
    paddingHorizontal: 20,
  },
  navIcon: {
    width: 24,
  },
  navLabel: {
    color: colors.onyx,
    flexShrink: 1,
    paddingLeft: 8,
    ...typography.body,
    fontSize: 15,
  },
  navLabelActive: {
    fontWeight: "600",
  },
  navRow: {
    alignItems: "center",
    borderRadius: 8,
    flexDirection: "row",
    marginHorizontal: 8,
    minHeight: 44,
    paddingLeft: 12,
    paddingRight: 12,
    paddingVertical: 8,
  },
  navRowActive: {
    backgroundColor: "rgba(34,32,29,0.06)",
  },
  pressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  profile: {
    backgroundColor: colors.mist,
  },
  profileBody: {
    flex: 1,
    gap: 2,
  },
  profileDivider: {
    marginHorizontal: 20,
  },
  profileName: {
    color: colors.onyx,
    fontSize: 17,
    fontWeight: "600",
  },
  profileRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 14,
    paddingBottom: 14,
    paddingHorizontal: 20,
    paddingTop: 18,
  },
  profileSubtitle: {
    color: colors.slate,
    fontSize: 13,
  },
  spacer: {
    flex: 1,
  },
  trailing: {
    color: colors.slate,
    paddingHorizontal: 6,
    ...typography.monoMeta,
  },
});
