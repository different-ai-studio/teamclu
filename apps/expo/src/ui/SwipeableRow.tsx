import { Ionicons } from "@expo/vector-icons";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";

import { impactMedium } from "../lib/haptics";

import { colors, spacing, typography } from "./theme";

export type SwipeableRowAction = {
  /** Short label shown under the icon (e.g. "Archive"). */
  label: string;
  /** Ionicons icon name (e.g. "archive-outline"). */
  iconName: React.ComponentProps<typeof Ionicons>["name"];
  /** Action handler. Receives nothing — the row identity is captured by the parent. */
  onPress: () => void;
  /** Render the action with the destructive (cinnabar) palette. Defaults to neutral. */
  destructive?: boolean;
};

export type SwipeableRowProps = {
  children: ReactNode;
  /** Leading-edge actions (revealed by swiping right). */
  leadingActions?: SwipeableRowAction[];
  /** Trailing-edge actions (revealed by swiping left). */
  trailingActions?: SwipeableRowAction[];
  /** Whether the row should react to swipes. Default true. */
  enabled?: boolean;
};

/**
 * Swipe a row to reveal action buttons, like iOS `.swipeActions`. Built on
 * gesture-handler's ReanimatedSwipeable, so the drag runs on the UI thread;
 * a firm tap when the actions snap open, and the row closes again once an
 * action is chosen. Actions are styled with Hai tokens.
 *
 * Requires `GestureHandlerRootView` to be mounted at the app root.
 */
export function SwipeableRow({
  children,
  leadingActions = [],
  trailingActions = [],
  enabled = true,
}: SwipeableRowProps) {
  if (!enabled || (leadingActions.length === 0 && trailingActions.length === 0)) {
    return <View>{children}</View>;
  }

  const renderActions =
    (actions: SwipeableRowAction[]) =>
    (_progress: unknown, _translation: unknown, methods: SwipeableMethods) => (
      <View style={styles.actionGroup}>
        {actions.map((action) => (
          <Pressable
            accessibilityLabel={action.label}
            accessibilityRole="button"
            key={action.label}
            onPress={() => {
              methods.close();
              action.onPress();
            }}
            style={({ pressed }) => [
              styles.action,
              action.destructive ? styles.actionDestructive : styles.actionNeutral,
              pressed ? styles.actionPressed : null,
            ]}
          >
            <Ionicons
              color={action.destructive ? colors.paper : colors.basalt}
              name={action.iconName}
              size={20}
            />
            <Text
              style={[
                styles.actionLabel,
                action.destructive ? styles.actionLabelDestructive : null,
              ]}
            >
              {action.label}
            </Text>
          </Pressable>
        ))}
      </View>
    );

  return (
    <ReanimatedSwipeable
      friction={2}
      leftThreshold={40}
      onSwipeableWillOpen={() => impactMedium()}
      overshootLeft={false}
      overshootRight={false}
      renderLeftActions={leadingActions.length > 0 ? renderActions(leadingActions) : undefined}
      renderRightActions={trailingActions.length > 0 ? renderActions(trailingActions) : undefined}
      rightThreshold={40}
    >
      {children}
    </ReanimatedSwipeable>
  );
}

const styles = StyleSheet.create({
  action: {
    alignItems: "center",
    gap: 4,
    justifyContent: "center",
    paddingHorizontal: spacing.lg,
  },
  actionDestructive: {
    backgroundColor: colors.cinnabar,
  },
  actionGroup: {
    flexDirection: "row",
  },
  actionLabel: {
    color: colors.basalt,
    ...typography.caption,
    fontSize: 11,
    fontWeight: "600",
  },
  actionLabelDestructive: {
    color: colors.paper,
  },
  actionNeutral: {
    backgroundColor: colors.pebble,
  },
  actionPressed: {
    opacity: 0.7,
  },
});

export default SwipeableRow;
