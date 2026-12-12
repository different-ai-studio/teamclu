import { Ionicons } from "@expo/vector-icons";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { colors, radii, spacing, typography } from "../../../ui/theme";
import {
  AGENT_TYPE_ORDER,
  AgentType,
  canConfirmSelection,
  initialModelId,
  initialWorkspaceId,
  PERMISSION_MODE_ORDER,
  type PermissionMode,
  resolveInitialAgentType,
  supportedAgentTypes,
  workspacePathLabel,
} from "./agent-config-helpers";
import { HeaderIconButton } from "../../../ui/atoms/HeaderIconButton";

export type { AgentType, PermissionMode };
export {
  AGENT_TYPE_ORDER,
  canConfirmSelection,
  initialWorkspaceId,
  resolveInitialAgentType,
  supportedAgentTypes,
};

export type AgentConfigSelection = {
  workspaceId: string;
  agentType: AgentType;
  /** Null = the agent's own default. Only set when `models` was passed. */
  modelId?: string | null;
  /** Only set when `showPermission` was passed. */
  permissionMode?: PermissionMode;
};

export type AgentConfigSheetProps = {
  actorDisplayName: string;
  workspaces: { id: string; path: string; name?: string | null }[];
  /** True while the agent's own workspaces are still being fetched. */
  isLoadingWorkspaces?: boolean;
  /**
   * The agent's model catalog (from its presence). Passing it — even empty —
   * shows the Model section.
   */
  models?: ReadonlyArray<{ id: string; displayName: string }>;
  initialModel?: string | null;
  /** Show the Ask / Full access choice. */
  showPermission?: boolean;
  initialPermissionMode?: PermissionMode;
  defaultType?: AgentType;
  /**
   * Backends this agent reports it can run (`actor.agentTypes`). Omitted or
   * unrecognised means pi only — the one backend the daemon runs (iOS #1681).
   */
  agentTypes?: ReadonlyArray<string>;
  onConfirm: (selection: AgentConfigSelection) => void;
  onCancel: () => void;
};

function RadioRow({
  detail,
  label,
  onPress,
  selected,
}: {
  detail?: string;
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.workspaceRow, pressed ? styles.workspaceRowPressed : null]}
    >
      <Ionicons
        color={selected ? colors.cinnabar : colors.slate}
        name={selected ? "radio-button-on" : "radio-button-off"}
        size={18}
        style={styles.radioIcon}
      />
      <View style={styles.radioText}>
        <Text style={styles.workspacePath}>{label}</Text>
        {detail ? <Text style={styles.radioDetail}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

const AGENT_TYPE_LABELS: Record<AgentType, string> = {
  pi: "Pi",
  claude: "Claude",
  opencode: "OpenCode",
  codex: "Codex",
};

export function AgentConfigSheet({
  actorDisplayName,
  workspaces,
  isLoadingWorkspaces = false,
  models,
  initialModel = null,
  showPermission = false,
  initialPermissionMode = "default",
  defaultType = "pi",
  agentTypes,
  onConfirm,
  onCancel,
}: AgentConfigSheetProps) {
  const { t } = useTranslation();
  const offeredTypes = supportedAgentTypes(agentTypes);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
    initialWorkspaceId(workspaces),
  );
  const [selectedType, setSelectedType] = useState<AgentType>(() =>
    resolveInitialAgentType(defaultType, offeredTypes),
  );

  const [selectedModelId, setSelectedModelId] = useState<string | null>(() =>
    initialModelId(initialModel, models ?? []),
  );
  const [selectedPermission, setSelectedPermission] =
    useState<PermissionMode>(initialPermissionMode);

  // The agent's own rows can land after the sheet opens; seat it on the first
  // (its default) once they do, unless the user already picked one.
  useEffect(() => {
    if (selectedWorkspaceId && workspaces.some((ws) => ws.id === selectedWorkspaceId)) return;
    setSelectedWorkspaceId(initialWorkspaceId(workspaces));
  }, [selectedWorkspaceId, workspaces]);

  const canConfirm = canConfirmSelection(selectedWorkspaceId);

  return (
    <View style={styles.screen}>
      <View style={styles.toolbar}>
        <HeaderIconButton accessibilityLabel={t("Cancel")} kind="close" onPress={onCancel} />
        <Text numberOfLines={1} style={styles.toolbarTitle}>
          {t("Configure {{value}}", { value: actorDisplayName })}
        </Text>
        <HeaderIconButton
          accessibilityLabel={t("Add")}
          disabled={!canConfirm}
          kind="confirm"
          onPress={() => {
            if (!canConfirm) return;
            onConfirm({
              workspaceId: selectedWorkspaceId,
              agentType: selectedType,
              ...(models ? { modelId: selectedModelId } : {}),
              ...(showPermission ? { permissionMode: selectedPermission } : {}),
            });
          }}
        />
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <Text style={styles.sectionHeader}>{t("WORKSPACE")}</Text>
        {workspaces.length === 0 ? (
          <Text style={styles.emptyHint}>
            {isLoadingWorkspaces ? t("Loading…") : t("No workspaces available.")}
          </Text>
        ) : (
          // Full paths: two checkouts ending in the same folder name are
          // otherwise indistinguishable.
          workspaces.map((ws) => (
            <RadioRow
              key={ws.id}
              label={workspacePathLabel(ws)}
              onPress={() => setSelectedWorkspaceId(ws.id)}
              selected={ws.id === selectedWorkspaceId}
            />
          ))
        )}

        {models ? (
          <>
            <Text style={[styles.sectionHeader, styles.sectionHeaderSpaced]}>{t("Model")}</Text>
            <RadioRow
              detail={models.length === 0 ? t("The agent isn't reporting models yet.") : undefined}
              label={t("Agent default")}
              onPress={() => setSelectedModelId(null)}
              selected={selectedModelId === null}
            />
            {models.map((model) => (
              <RadioRow
                detail={model.displayName && model.displayName !== model.id ? model.id : undefined}
                key={model.id}
                label={model.displayName || model.id}
                onPress={() => setSelectedModelId(model.id)}
                selected={selectedModelId === model.id}
              />
            ))}
          </>
        ) : null}

        {showPermission ? (
          <>
            <Text style={[styles.sectionHeader, styles.sectionHeaderSpaced]}>
              {t("Permissions")}
            </Text>
            {PERMISSION_MODE_ORDER.map((mode) => (
              <RadioRow
                detail={
                  mode === "full_access"
                    ? t("Agents run tools without asking")
                    : t("Approve each tool request")
                }
                key={mode}
                label={mode === "full_access" ? t("Full access") : t("Ask")}
                onPress={() => setSelectedPermission(mode)}
                selected={selectedPermission === mode}
              />
            ))}
          </>
        ) : null}

        {offeredTypes.length > 1 ? (
          <>
            <Text style={[styles.sectionHeader, styles.sectionHeaderSpaced]}>
              {t("AGENT TYPE")}
            </Text>
            <View style={styles.segmented}>
              {offeredTypes.map((type) => {
                const selected = type === selectedType;
                return (
                  <Pressable
                    accessibilityRole="button"
                    key={type}
                    onPress={() => setSelectedType(type)}
                    style={({ pressed }) => [
                      styles.segment,
                      selected ? styles.segmentActive : null,
                      pressed ? styles.segmentPressed : null,
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentLabel,
                        selected ? styles.segmentLabelActive : null,
                      ]}
                    >
                      {AGENT_TYPE_LABELS[type]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  emptyHint: {
    color: colors.slate,
    paddingVertical: spacing.sm,
    ...typography.caption,
  },
  radioDetail: {
    color: colors.slate,
    ...typography.caption,
  },
  radioIcon: {
    marginTop: 2,
  },
  radioText: {
    flex: 1,
    gap: 2,
  },
  screen: {
    backgroundColor: colors.paper,
    flex: 1,
  },
  sectionHeader: {
    color: colors.slate,
    paddingHorizontal: spacing.xs,
    ...typography.monoMeta,
    fontSize: 10.5,
    fontWeight: "600",
    letterSpacing: 0.4,
    textTransform: "uppercase",
  },
  sectionHeaderSpaced: {
    marginTop: spacing.lg,
  },
  segment: {
    alignItems: "center",
    flex: 1,
    paddingVertical: 10,
  },
  segmentActive: {
    backgroundColor: colors.paper,
  },
  segmentLabel: {
    color: colors.basalt,
    ...typography.body,
    fontWeight: "500",
  },
  segmentLabelActive: {
    color: colors.onyx,
    fontWeight: "700",
  },
  segmentPressed: {
    opacity: 0.85,
  },
  segmented: {
    backgroundColor: colors.mist,
    borderColor: colors.hairline,
    borderRadius: radii.button,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    overflow: "hidden",
  },
  toolbar: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderBottomColor: colors.hairline,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
  },
  toolbarTitle: {
    color: colors.onyx,
    flex: 1,
    paddingHorizontal: spacing.sm,
    textAlign: "center",
    ...typography.body,
    fontWeight: "600",
  },
  workspacePath: {
    color: colors.onyx,
    ...typography.body,
  },
  workspaceRow: {
    alignItems: "flex-start",
    flexDirection: "row",
    gap: spacing.sm,
    paddingVertical: 10,
  },
  workspaceRowPressed: {
    opacity: 0.7,
  },
});
