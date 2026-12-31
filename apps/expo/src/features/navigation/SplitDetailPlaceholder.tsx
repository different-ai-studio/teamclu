import { Ionicons } from "@expo/vector-icons";
import { useTranslation } from "react-i18next";
import { StyleSheet, Text, View } from "react-native";

import { colors, iosType, spacing } from "../../ui/theme";
import type { NavSection } from "./NavDrawer";

type IconName = React.ComponentProps<typeof Ionicons>["name"];

function placeholderCopy(section: NavSection): {
  icon: IconName;
  titleKey: string;
  descriptionKey: string;
} {
  switch (section) {
    case "actors":
      return {
        icon: "people-outline",
        titleKey: "No Contact Selected",
        descriptionKey: "Pick someone from the list.",
      };
    case "ideas":
      return {
        icon: "bulb-outline",
        titleKey: "No Idea Selected",
        descriptionKey: "Pick an idea from the list.",
      };
    case "skills":
      return {
        icon: "sparkles-outline",
        titleKey: "Skills",
        descriptionKey: "Pick an item from the list.",
      };
    case "apps":
      return {
        icon: "browsers-outline",
        titleKey: "Apps",
        descriptionKey: "Pick an item from the list.",
      };
    case "documents":
      return {
        icon: "bookmark-outline",
        titleKey: "Documents",
        descriptionKey: "Pick an item from the list.",
      };
    case "shortcuts":
      return {
        icon: "star-outline",
        titleKey: "Shortcuts",
        descriptionKey: "Pick an item from the list.",
      };
    case "mcp":
      return {
        icon: "hardware-chip-outline",
        titleKey: "MCP",
        descriptionKey: "Pick an item from the list.",
      };
    case "env":
      return {
        icon: "cube-outline",
        titleKey: "Key vault",
        descriptionKey: "Pick an item from the list.",
      };
    case "sessions":
    default:
      return {
        icon: "chatbubbles-outline",
        titleKey: "No Session Selected",
        descriptionKey: "Pick a session from the list, or start a new one.",
      };
  }
}

/**
 * Empty state shown in the split layout's detail column when nothing is
 * selected in the active section. Mirrors iOS `SessionsHome.detailPlaceholder`.
 */
export function SplitDetailPlaceholder({
  section = "sessions",
}: {
  section?: NavSection;
}) {
  const { t } = useTranslation();
  const copy = placeholderCopy(section);
  return (
    <View style={styles.root} testID="split.detailPlaceholder">
      <Ionicons color={colors.slate} name={copy.icon} size={40} />
      <Text style={styles.title}>
        {section === "shortcuts" ? t(copy.titleKey, { context: "nav" }) : t(copy.titleKey)}
      </Text>
      <Text style={styles.description}>{t(copy.descriptionKey)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  description: {
    color: colors.slate,
    maxWidth: 300,
    textAlign: "center",
    ...iosType.subheadline,
  },
  root: {
    alignItems: "center",
    backgroundColor: colors.mist,
    flex: 1,
    gap: spacing.sm,
    justifyContent: "center",
    paddingHorizontal: spacing.xxl,
  },
  title: {
    color: colors.onyx,
    marginTop: spacing.xs,
    textAlign: "center",
    ...iosType.headline,
  },
});
