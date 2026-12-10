import { Ionicons } from "@expo/vector-icons";
import { ActivityIndicator, StyleSheet, type StyleProp, type ViewStyle } from "react-native";

import { colors } from "../theme";
import { PressableScale } from "./PressableScale";

export type HeaderIconKind = "close" | "confirm";

/**
 * A sheet header's verb as an icon — ✕ to leave, ✓ to commit — instead of a
 * word, matching the iOS app's `ToolbarIconButton`. The word ("Cancel",
 * "Save", …) stays as the accessibility label. `isLoading` swaps ✓ for a
 * spinner while the commit runs.
 */
export function HeaderIconButton({
  accessibilityLabel,
  disabled = false,
  isLoading = false,
  kind,
  onPress,
  size = 26,
  style,
  testID,
}: {
  accessibilityLabel: string;
  disabled?: boolean;
  isLoading?: boolean;
  kind: HeaderIconKind;
  onPress: () => void;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  if (isLoading) {
    return (
      <ActivityIndicator
        color={colors.cinnabar}
        style={[styles.slot, { minWidth: size }, style]}
        testID={testID ? `${testID}.loading` : undefined}
      />
    );
  }
  const color = disabled
    ? colors.slate
    : kind === "close"
      ? colors.onyx
      : colors.cinnabar;
  return (
    <PressableScale
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={onPress}
      style={[styles.slot, style]}
      testID={testID}
    >
      <Ionicons
        color={color}
        name={kind === "close" ? "close" : "checkmark"}
        size={size}
        style={disabled ? styles.faded : null}
      />
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  faded: {
    opacity: 0.6,
  },
  slot: {
    alignItems: "center",
    justifyContent: "center",
  },
});
