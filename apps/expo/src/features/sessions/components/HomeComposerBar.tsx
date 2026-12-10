import { Ionicons } from "@expo/vector-icons";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { impactLight } from "../../../lib/haptics";
import { colors, shadows, typography } from "../../../ui/theme";
import {
  COMPOSER_BAR_HEIGHT,
  ComposerAgentButton,
  type ComposerAgent,
} from "./ComposerAgentButton";

export type HomeComposerBarProps = {
  /** The default agent's name for the placeholder; null when there is none yet. */
  agentName: string | null;
  /** Replaces the "Message <agent>…" placeholder (an app's page). */
  placeholder?: string;
  onCompose: () => void;
  /** Omitted hides the mic. */
  onVoice?: () => void;
  /** Opens the plus sheet. Omitted hides the `+`. */
  onPlus?: () => void;
  /** The agent on the round button at the far right. */
  agent?: ComposerAgent | null;
  /** Opens the default-agent picker. Omitted hides the round button. */
  onPickAgent?: () => void;
};

/**
 * The bar pinned under the session list, after 灵光's: one tall pill — `+`,
 * a placeholder that opens New Session, a mic — and the default agent in a
 * round button beside it, which picks a different default. It replaced the
 * tab bar, and with it the header's new-session button and the Voice tab.
 */
export function HomeComposerBar({
  agentName,
  placeholder,
  onCompose,
  onVoice,
  onPlus,
  agent = null,
  onPickAgent,
}: HomeComposerBarProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  return (
    <View
      // Into the home-indicator reserve, as iOS does, so the bar sits where the
      // session composer rests and does not jump when a session pushes in.
      style={[styles.bar, { paddingBottom: Math.max(insets.bottom - 12, 8) }]}
      testID="sessions.composerBar"
    >
      <View style={styles.pill}>
        {onPlus ? (
          <Pressable
            accessibilityLabel={t("Attach")}
            accessibilityRole="button"
            onPress={onPlus}
            style={({ pressed }) => [styles.pillButton, pressed ? styles.pressed : null]}
            testID="sessions.plusButton"
          >
            <Ionicons color={colors.onyx} name="add" size={26} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityLabel={t("New Session")}
          accessibilityRole="button"
          onPress={onCompose}
          style={({ pressed }) => [
            styles.field,
            onPlus ? null : styles.fieldLeading,
            pressed ? styles.pressed : null,
          ]}
          testID="sessions.composerField"
        >
          <Text numberOfLines={1} style={styles.placeholder}>
            {placeholder ??
              (agentName ? t("Message {{value}}…", { value: agentName }) : t("Message"))}
          </Text>
        </Pressable>
        {onVoice ? (
          <Pressable
            accessibilityLabel={t("Voice")}
            accessibilityRole="button"
            onPress={() => {
              impactLight();
              onVoice();
            }}
            style={({ pressed }) => [styles.pillButton, pressed ? styles.pressed : null]}
            testID="sessions.voiceButton"
          >
            <Ionicons color={colors.onyx} name="mic-outline" size={24} />
          </Pressable>
        ) : null}
      </View>
      {onPickAgent ? (
        <ComposerAgentButton
          accessibilityLabel={t("Choose Default Agent")}
          agent={agent}
          onPress={onPickAgent}
          testID="sessions.defaultAgentButton"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    alignItems: "center",
    backgroundColor: colors.mist,
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  field: {
    alignSelf: "stretch",
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  fieldLeading: {
    paddingLeft: 20,
  },
  pill: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: COMPOSER_BAR_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    flexDirection: "row",
    height: COMPOSER_BAR_HEIGHT,
    paddingHorizontal: 6,
    ...shadows.composer,
  },
  pillButton: {
    alignItems: "center",
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  placeholder: {
    color: colors.slate,
    ...typography.body,
  },
  pressed: {
    opacity: 0.7,
  },
});
