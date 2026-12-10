import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View } from "react-native";

import { colors, hai, shadows } from "../../../ui/theme";
import { SessionAvatar } from "./SessionAvatar";
import { PressableScale } from "../../../ui/atoms/PressableScale";
import { impactLight } from "../../../lib/haptics";

/** The agent a composer bar shows on its far right. */
export type ComposerAgent = {
  actorId: string;
  displayName: string;
  avatarUrl?: string | null;
};

export const COMPOSER_BAR_HEIGHT = 56;
const AVATAR_SIZE = 40;

/**
 * The round button at the far right of both composer bars, after 灵光's: the
 * agent the bar talks to. The home bar opens the default-agent picker from
 * it, a session's composer its agent selection. A count badge marks more than
 * one addressed agent; with none, a plain agent glyph stands in.
 */
export function ComposerAgentButton({
  agent,
  count = agent ? 1 : 0,
  accessibilityLabel,
  disabled = false,
  onPress,
  testID,
}: {
  agent: ComposerAgent | null;
  count?: number;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress?: () => void;
  testID?: string;
}) {
  return (
    <PressableScale
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      disabled={disabled || !onPress}
      onPress={
        onPress
          ? () => {
              impactLight();
              onPress();
            }
          : undefined
      }
      style={styles.button}
      testID={testID}
    >
      {agent ? (
        <SessionAvatar
          activity="quiet"
          faces={[
            {
              actorId: agent.actorId,
              displayName: agent.displayName,
              isAgent: true,
              isCurrentUser: false,
              avatarUrl: agent.avatarUrl ?? null,
            },
          ]}
          isGroup={false}
          size={AVATAR_SIZE}
          unread={{ kind: "none" }}
        />
      ) : (
        <Ionicons color={colors.slate} name="sparkles-outline" size={22} />
      )}
      {count > 1 ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{count}</Text>
        </View>
      ) : null}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignItems: "center",
    backgroundColor: hai.cinnabar,
    borderColor: colors.paper,
    borderRadius: 999,
    borderWidth: 1.5,
    justifyContent: "center",
    minHeight: 18,
    minWidth: 18,
    paddingHorizontal: 4,
    position: "absolute",
    right: 0,
    top: 0,
  },
  badgeText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontVariant: ["tabular-nums"],
    fontWeight: "700",
  },
  button: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: COMPOSER_BAR_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    height: COMPOSER_BAR_HEIGHT,
    justifyContent: "center",
    width: COMPOSER_BAR_HEIGHT,
    ...shadows.composer,
  },
});
