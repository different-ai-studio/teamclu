import { Ionicons } from "@expo/vector-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { Hairline } from "../../../ui/atoms/Hairline";
import { t } from "../../../lib/i18n";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../../ui/GlassHeader";
import { HeaderBackButton } from "../../../ui/HeaderBackButton";
import { colors, hai, radii, spacing, typography } from "../../../ui/theme";
import { showActionSheet } from "../../../ui/action-sheet";
import type { ConnectedAgent } from "../connected-agent-types";
import {
  isActorScopedResource,
  type TeamEnvSecret,
  type TeamMcpServer,
  type TeamResourceKind,
  type TeamSkill,
} from "../team-resources-api";
import type { TeamResourceDetailItem } from "./TeamResourceDetailScreen";

/**
 * Second-level destination from an actor's detail screen: the skills or MCP
 * servers that actor has installed, or the team's environment keys. Ported from
 * the iOS `ActorResourceListView`.
 *
 * With `scope="team"` it is the nav drawer's 技能 / MCP / 密钥保险箱 page
 * instead: every row in the team catalog, badged with whether the caller has
 * it. Read-only either way — installing is a desktop concern.
 */

export type ResourceListScope = "actor" | "team";

export type ActorResourceListScreenProps = {
  actorName: string;
  envKeys?: ReadonlyArray<TeamEnvSecret>;
  errorMessage?: string | null;
  isLoading: boolean;
  kind: TeamResourceKind;
  /** Optional leading button (e.g. menu button in two-column split mode). */
  leftButton?: ReactNode;
  onClose?: () => void;
  servers?: ReadonlyArray<TeamMcpServer>;
  skills?: ReadonlyArray<TeamSkill>;
  /** `actor` (default): one actor's installs, closed with ✕. `team`: the whole catalog, pushed. */
  scope?: ResourceListScope;
  /** Pull to refresh, when given. */
  onRefresh?: () => void;
  /** When given, rows open their detail page (the drawer's team catalogs). */
  onOpen?: (item: TeamResourceDetailItem) => void;
  isRefreshing?: boolean;
  /**
   * The drawer's 技能 / MCP pages: the agents the caller can manage, and which
   * one's installs the rows show. Given only for actor-scoped kinds.
   */
  agentPicker?: {
    agents: ReadonlyArray<ConnectedAgent>;
    selectedId: string | null;
    isLoading: boolean;
    onSelect: (agentId: string) => void;
  };
};

export function resourceKindTitle(kind: TeamResourceKind): string {
  switch (kind) {
    case "skills":
      return t("Skills");
    case "mcp":
      return t("MCP");
    case "env":
      return t("Env");
  }
}

function screenTitle(kind: TeamResourceKind, scope: ResourceListScope): string {
  // The drawer calls the team env list 密钥保险箱; on an actor page it stays 环境变量.
  if (scope === "team" && kind === "env") return t("Key vault");
  return resourceKindTitle(kind);
}

function emptyTitle(kind: TeamResourceKind, scope: ResourceListScope): string {
  if (scope === "team") {
    switch (kind) {
      case "skills":
        return t("No team skills yet");
      case "mcp":
        return t("No team MCP servers yet");
      case "env":
        return t("No environment keys");
    }
  }
  switch (kind) {
    case "skills":
      return t("No skills installed");
    case "mcp":
      return t("No MCP servers installed");
    case "env":
      return t("No environment keys");
  }
}

function emptyDescription(
  kind: TeamResourceKind,
  actorName: string,
  scope: ResourceListScope,
): string {
  if (kind === "env") return t("This team has not set any shared environment variables.");
  if (scope === "team") return t("Add them from the desktop app and they will show up here.");
  return t("{{value}} has nothing installed from the team catalog yet.", { value: actorName });
}

function formatUpdated(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString();
}

export function ActorResourceListScreen({
  actorName,
  envKeys,
  errorMessage,
  isLoading,
  kind,
  leftButton,
  onClose,
  servers,
  skills,
  scope = "actor",
  onRefresh,
  onOpen,
  isRefreshing = false,
  agentPicker,
}: ActorResourceListScreenProps) {
  const { t: tHook } = useTranslation();
  const isTeam = scope === "team";
  const rows =
    kind === "skills" ? skills ?? [] : kind === "mcp" ? servers ?? [] : envKeys ?? [];
  const isEmpty = rows.length === 0;
  // With a picker but no agent there is nobody whose installs to badge.
  const showInstalled = isTeam && (!agentPicker || agentPicker.selectedId !== null);

  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {leftButton ?? (isTeam && onClose ? <HeaderBackButton onPress={onClose} /> : null)}
        </View>
        <Text style={styles.headerTitle}>{screenTitle(kind, scope)}</Text>
        {isTeam ? (
          <View style={styles.headerSlot} />
        ) : onClose ? (
          <Pressable hitSlop={8} onPress={onClose} style={styles.headerSlot}>
            <Ionicons color={colors.onyx} name="close" size={26} />
          </Pressable>
        ) : (
          <View style={styles.headerSlot} />
        )}
      </GlassHeader>

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          onRefresh ? (
            <RefreshControl
              onRefresh={onRefresh}
              progressViewOffset={GLASS_HEADER_HEIGHT}
              refreshing={isRefreshing}
              tintColor={colors.slate}
            />
          ) : undefined
        }
      >
        {isTeam && isActorScopedResource(kind) ? null : (
          <Text style={styles.scopeNote}>
            {isActorScopedResource(kind)
              ? tHook("Installed for {{value}}.", { value: actorName })
              : tHook("Shared by the whole team. Values are encrypted and never leave the server in the clear.")}
          </Text>
        )}

        {agentPicker ? <AgentPickerRow picker={agentPicker} /> : null}

        {errorMessage ? (
          <View style={styles.card}>
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : isLoading ? (
          <View style={styles.stateRow}>
            <ActivityIndicator color={colors.slate} />
          </View>
        ) : isEmpty ? (
          <View style={styles.stateBlock}>
            <Text style={styles.stateTitle}>{emptyTitle(kind, scope)}</Text>
            <Text style={styles.stateBody}>{emptyDescription(kind, actorName, scope)}</Text>
          </View>
        ) : (
          <View style={styles.card}>
            {kind === "skills"
              ? (skills ?? []).map((skill, index) => (
                  <View key={skill.id}>
                    <OpenableRow onPress={onOpen ? () => onOpen({ kind: "skills", skill }) : undefined}>
                      <View style={styles.rowHeader}>
                        <Text style={styles.rowTitle}>{skill.slug}</Text>
                        {showInstalled && skill.installed ? <InstalledTag /> : null}
                        {skill.hasUpdate ? (
                          <Text style={styles.updateTag}>{tHook("UPDATE")}</Text>
                        ) : null}
                        <View style={styles.rowSpacer} />
                        {skill.installedVersion !== null ? (
                          <Text style={styles.rowMeta}>v{skill.installedVersion}</Text>
                        ) : isTeam ? (
                          <Text style={styles.rowMeta}>v{skill.latestVersion}</Text>
                        ) : null}
                      </View>
                      {skill.summary ? (
                        <Text numberOfLines={2} style={styles.rowSubtitle}>
                          {skill.summary}
                        </Text>
                      ) : null}
                      {isTeam && skill.whenToUse ? (
                        <Text numberOfLines={3} style={styles.rowSubtitle}>
                          {tHook("When to use: {{value}}", { value: skill.whenToUse })}
                        </Text>
                      ) : null}
                    </OpenableRow>
                    {index < (skills ?? []).length - 1 ? <Hairline /> : null}
                  </View>
                ))
              : null}

            {kind === "mcp"
              ? (servers ?? []).map((server, index) => {
                  // `local` runs a command, `remote` hits a URL — exactly one
                  // is populated, so show whichever it is.
                  const detail = server.command ?? server.url ?? "";
                  return (
                    <View key={server.id}>
                      <OpenableRow onPress={onOpen ? () => onOpen({ kind: "mcp", server }) : undefined}>
                        <View style={styles.rowHeader}>
                          <Text style={styles.rowTitle}>{server.name}</Text>
                          {showInstalled && server.installed ? <InstalledTag /> : null}
                          <View style={styles.rowSpacer} />
                          <Text style={styles.rowMeta}>{server.transport.toUpperCase()}</Text>
                        </View>
                        {isTeam && server.description ? (
                          <Text numberOfLines={2} style={styles.rowSubtitle}>
                            {server.description}
                          </Text>
                        ) : null}
                        {detail ? (
                          <Text numberOfLines={1} style={styles.rowMono}>
                            {detail}
                          </Text>
                        ) : null}
                      </OpenableRow>
                      {index < (servers ?? []).length - 1 ? <Hairline /> : null}
                    </View>
                  );
                })
              : null}

            {kind === "env"
              ? (envKeys ?? []).map((secret, index) => (
                  <View key={secret.keyId}>
                    <OpenableRow
                      onPress={onOpen ? () => onOpen({ kind: "env", key: secret }) : undefined}
                      style={styles.envRow}
                    >
                      <Text style={styles.rowMono}>{secret.keyId}</Text>
                      <View style={styles.rowSpacer} />
                      <Text style={styles.rowMeta}>{formatUpdated(secret.updatedAt)}</Text>
                    </OpenableRow>
                    {index < (envKeys ?? []).length - 1 ? <Hairline /> : null}
                  </View>
                ))
              : null}
          </View>
        )}

        {isTeam && !errorMessage && !isLoading ? (
          <Text style={styles.scopeNote}>
            {kind === "env"
              ? tHook("Values are set and used from the desktop app.")
              : tHook("Read-only here. Install, update and remove from the desktop app.")}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

/** A row; pressable with a trailing chevron when it opens a detail page. */
function OpenableRow({
  onPress,
  style,
  children,
}: {
  onPress?: () => void;
  style?: object;
  children: React.ReactNode;
}) {
  if (!onPress) return <View style={[styles.row, style]}>{children}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, styles.openableRow, pressed ? styles.pressed : null]}
    >
      <View style={[styles.openableBody, style]}>{children}</View>
      <Ionicons color={colors.slate} name="chevron-forward" size={14} />
    </Pressable>
  );
}

/** The desktop's agent dropdown above Skills / MCP: whose installs these are. */
function AgentPickerRow({ picker }: { picker: NonNullable<ActorResourceListScreenProps["agentPicker"]> }) {
  const { t: tHook } = useTranslation();
  const selected = picker.agents.find((agent) => agent.agentId === picker.selectedId) ?? null;
  const label = selected
    ? selected.displayName
    : picker.isLoading
      ? tHook("Loading agents…")
      : tHook("No agents you can manage");
  const canPick = picker.agents.length > 0;
  const open = () => {
    if (!canPick) return;
    showActionSheet(
      picker.agents.map((agent) => ({
        label: agent.displayName,
        checked: agent.agentId === picker.selectedId,
        run: () => picker.onSelect(agent.agentId),
      })),
      { cancelLabel: tHook("Cancel"), title: tHook("Agent") },
    );
  };
  return (
    <Pressable
      accessibilityLabel={tHook("Agent")}
      accessibilityRole="button"
      disabled={!canPick}
      onPress={open}
      style={({ pressed }) => [styles.card, styles.agentRow, pressed ? styles.pressed : null]}
    >
      <Ionicons color={colors.basalt} name="hardware-chip-outline" size={18} />
      <Text numberOfLines={1} style={[styles.agentLabel, selected ? null : styles.agentPlaceholder]}>
        {label}
      </Text>
      {canPick ? <Ionicons color={colors.slate} name="chevron-expand" size={16} /> : null}
    </Pressable>
  );
}

function InstalledTag() {
  const { t: tHook } = useTranslation();
  return <Text style={styles.installedTag}>{tHook("INSTALLED")}</Text>;
}

const styles = StyleSheet.create({
  agentLabel: {
    color: colors.onyx,
    flex: 1,
    ...typography.body,
    fontWeight: "600",
  },
  agentPlaceholder: {
    color: colors.slate,
    fontWeight: "400",
  },
  agentRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  content: {
    gap: spacing.md,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  envRow: {
    alignItems: "center",
    flexDirection: "row",
  },
  errorText: {
    color: hai.cinnabarDeep,
    padding: spacing.md,
    ...typography.secondaryBody,
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  headerTitle: {
    color: colors.onyx,
    ...typography.sectionTitle,
  },
  row: {
    gap: 3,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  installedTag: {
    color: hai.sage,
    fontSize: 10,
    fontWeight: "700",
  },
  openableBody: {
    flex: 1,
    gap: 3,
  },
  openableRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
  },
  pressed: {
    backgroundColor: "rgba(34,32,29,0.04)",
  },
  rowHeader: {
    alignItems: "center",
    flexDirection: "row",
    gap: 6,
  },
  rowMeta: {
    color: colors.slate,
    ...typography.monoMeta,
  },
  rowMono: {
    color: colors.basalt,
    ...typography.monoMeta,
  },
  rowSpacer: {
    flex: 1,
  },
  rowSubtitle: {
    color: colors.slate,
    ...typography.caption,
  },
  rowTitle: {
    color: colors.onyx,
    ...typography.body,
    fontWeight: "600",
  },
  scopeNote: {
    color: colors.slate,
    paddingHorizontal: spacing.xs,
    ...typography.caption,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  stateBlock: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  stateBody: {
    color: colors.basalt,
    ...typography.secondaryBody,
  },
  stateRow: {
    paddingVertical: spacing.lg,
  },
  stateTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
  },
  updateTag: {
    color: hai.cinnabar,
    fontSize: 10,
    fontWeight: "700",
  },
});

export default ActorResourceListScreen;
