import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";

import { colors, hai } from "../../../ui/theme";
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
/** Gap between the agent disc and the pill's edge: the disc sits inside the
 *  pill, flush right, as on 灵光's bar. */
export const COMPOSER_DISC_INSET = 4;
const DISC_SIZE = COMPOSER_BAR_HEIGHT - 2 * COMPOSER_DISC_INSET;
const AVATAR_SIZE = DISC_SIZE - 8;

/**
 * The raised disc at the right end of both composer pills, inside them, after 灵光's: the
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
  style,
  testID,
}: {
  agent: ComposerAgent | null;
  count?: number;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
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
      style={[styles.button, style]}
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
    borderRadius: DISC_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    height: DISC_SIZE,
    justifyContent: "center",
    width: DISC_SIZE,
    // A light lift off the pill, not the pill's own floating shadow.
    shadowColor: hai.onyx,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 3,
    elevation: 1,
  },
});
