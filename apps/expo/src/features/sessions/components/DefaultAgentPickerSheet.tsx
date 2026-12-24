import { Ionicons } from "@expo/vector-icons";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { Hairline } from "../../../ui/atoms/Hairline";
import { colors, hai, radii, spacing, typography } from "../../../ui/theme";
import type { ComposerAgent } from "./ComposerAgentButton";
import { SessionAvatar } from "./SessionAvatar";
import { PressableScale } from "../../../ui/atoms/PressableScale";

export type DefaultAgentPickerSheetProps = {
  agents: ReadonlyArray<ComposerAgent>;
  selectedAgentId: string | null;
  /** The agent whose save is in flight, spinning in place of its check. */
  savingAgentId?: string | null;
  errorMessage?: string | null;
  onPick: (agentId: string) => void;
  onClose: () => void;
};

/**
 * Opened from the home bar's agent button: the agents this viewer can reach,
 * the current default checked. Picking one makes it the viewer's own default
 * (`PUT /v1/teams/:id/members/me/default-agent`), the same setting as the
 * actor page's "Set as default".
 */
export function DefaultAgentPickerSheet({
  agents,
  selectedAgentId,
  savingAgentId = null,
  errorMessage = null,
  onPick,
  onClose,
}: DefaultAgentPickerSheetProps) {
  const { t } = useTranslation();
  return (
    <View style={styles.screen} testID="defaultAgentPicker">
      <View style={styles.header}>
        <View style={styles.headerSlot} />
        <Text style={styles.title}>{t("Choose Default Agent")}</Text>
        <PressableScale
          accessibilityLabel={t("Close")}
          accessibilityRole="button"
          hitSlop={8}
          onPress={onClose}
          style={styles.headerSlot}
        >
          <Ionicons color={colors.onyx} name="close" size={26} />
        </PressableScale>
      </View>
      <ScrollView contentContainerStyle={styles.body}>
        {agents.length === 0 ? (
          <Text style={styles.empty}>{t("No agents connected to you yet.")}</Text>
        ) : (
          <View style={styles.card}>
            {agents.map((agent, index) => {
              const isSelected = agent.actorId === selectedAgentId;
              return (
                <View key={agent.actorId}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    disabled={savingAgentId !== null}
                    onPress={() => onPick(agent.actorId)}
                    style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
                    testID={`defaultAgentPicker.row.${agent.actorId}`}
                  >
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
                      size={36}
                      unread={{ kind: "none" }}
                    />
                    <Text numberOfLines={1} style={styles.name}>
                      {agent.displayName}
                    </Text>
                    {savingAgentId === agent.actorId ? (
                      <ActivityIndicator color={colors.slate} size="small" />
                    ) : isSelected ? (
                      <Ionicons color={hai.cinnabar} name="checkmark" size={20} />
                    ) : null}
                  </Pressable>
                  {index < agents.length - 1 ? <Hairline /> : null}
                </View>
              );
            })}
          </View>
        )}
        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: spacing.md,
    padding: spacing.lg,
  },
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  empty: {
    color: colors.slate,
    textAlign: "center",
    ...typography.body,
  },
  error: {
    color: hai.cinnabarDeep,
    ...typography.caption,
  },
  header: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  name: {
    color: colors.onyx,
    flex: 1,
    ...typography.body,
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  rowPressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  title: {
    color: colors.onyx,
    ...typography.sectionTitle,
  },
});
