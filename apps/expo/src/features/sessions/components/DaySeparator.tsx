import { StyleSheet, Text, View } from "react-native";

import { colors, iosType, spacing } from "../../../ui/theme";

export type DaySeparatorProps = {
  label: string;
};

/**
 * The centred time label between messages, IM style: the day and time on
 * the first message of a day, just the time after a pause (`feed-layout`).
 * Plain small slate text with no rules, as iOS `FeedTimeMarkerLabel`.
 */
export function DaySeparator({ label }: DaySeparatorProps) {
  return (
    <View accessibilityRole="header" style={styles.row}>
      <Text style={styles.label}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  label: {
    color: colors.slate,
    ...iosType.caption2,
  },
  row: {
    alignItems: "center",
    paddingBottom: 2,
    paddingHorizontal: spacing.lg,
    paddingTop: 10,
  },
});

export default DaySeparator;
