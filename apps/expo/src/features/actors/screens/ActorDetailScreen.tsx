import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { Hairline } from "../../../ui/atoms/Hairline";
import { SectionEyebrow } from "../../../ui/atoms/SectionEyebrow";
import { StatusDot } from "../../../ui/atoms/StatusDot";
import { formatRelativeTime } from "../../../lib/relative-time";
import { t } from "../../../lib/i18n";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../../ui/GlassHeader";
import { HeaderBackButton } from "../../../ui/HeaderBackButton";
import { colors, hai, radii, spacing, typography } from "../../../ui/theme";
import { PrimaryButton } from "../../../ui/button";
import { actorKindLabelFor, actorStatusIcon } from "../actor-kind";
import type { ActorClientVersion } from "../actor-api";
import { isActorOnline, type Actor } from "../actor-types";
import { newestDaemonVersion, type DaemonUpdateOutcome } from "../daemon-update";
import type { AgentAuthorizedHuman } from "../connected-agent-types";
import type { MemberActivityStats } from "../member-activity-stats";
import { formatTokens } from "../team-stats";
import { workspacePathLabel } from "../../sessions/components/agent-config-helpers";
import {
  isActorScopedResource,
  resourceCount,
  type TeamResourceCounts,
  type TeamResourceKind,
} from "../team-resources-api";
import { AvatarImage } from "../../../ui/atoms/AvatarImage";
import { ImageLightbox } from "../../sessions/components/ImageLightbox";

export type AgentWorkspaceChoice = {
  id: string;
  name: string;
  path: string | null;
  agentId?: string | null;
};

export type ActorDetailScreenProps = {
  actor: Actor | null;
  isLoading: boolean;
  isMe: boolean;
  isRefreshing?: boolean;
  isRemoving?: boolean;
  isCreatingReinvite?: boolean;
  isGrantingAuthorizedHuman?: boolean;
  isLoadingAuthorizedHumans?: boolean;
  isAddingAgentWorkspace?: boolean;
  isRemovingAgentWorkspace?: boolean;
  isRevokingAuthorizedHuman?: boolean;
  isSavingAgentDefaults?: boolean;
  isUpdatingAgentVisibility?: boolean;
  /** True while an owner's new agent avatar uploads or saves. */
  isUpdatingAgentAvatar?: boolean;
  /** Present for the agent's owner or a team owner/admin: change or remove its avatar. */
  onEditAgentAvatar?: () => void;
  onClose?: () => void;
  onCreateReinvite?: () => void;
  onGrantAuthorizedHuman?: (memberActorId: string) => void;
  onAddAgentWorkspace?: (path: string) => void;
  onMakeAgentPersonal?: () => void;
  onRefresh?: () => void;
  onRemoveActor?: () => void;
  onRemoveAgentWorkspace?: (workspaceId: string) => void;
  onRevokeAuthorizedHuman?: (memberActorId: string) => void;
  onSelectSession?: (sessionId: string) => void;
  /**
   * Opens the new-session screen with this actor preselected. Omitted (the
   * viewer's own page, an agent they cannot reach) hides the button.
   */
  onStartSession?: () => void;
  /** Drill into this actor's installed skills / MCP servers, or the team's env keys. */
  onSelectResource?: (kind: TeamResourceKind) => void;
  onShareAgentToTeam?: () => void;
  onUpdateAgentDefaults?: (patch: {
    defaultWorkspaceId?: string | null;
    defaultAgentType?: string | null;
  }) => void;
  agentWorkspaces?: ReadonlyArray<AgentWorkspaceChoice>;
  authorizedHumans?: ReadonlyArray<AgentAuthorizedHuman>;
  authorizedMemberCandidates?: ReadonlyArray<Actor>;
  recentSessions?: ReadonlyArray<{
    sessionId: string;
    title: string;
    lastMessageAt: string;
  }>;
  /**
   * A person's activity row (tokens this month, ideas on the board). Null
   * until it loads — "—" rather than a fabricated zero. Members only; agents
   * show their installed resources instead.
   */
  memberStats?: MemberActivityStats | null;
  /** Opens the ideas behind the member's IDEAS number. */
  onOpenMemberIdeas?: () => void;
  /** Null until the first fetch lands, so the row can tell "loading" from a real zero. */
  resourceCounts?: TeamResourceCounts | null;
  /** True when this agent is the signed-in member's personal default agent. */
  isMyDefaultAgent?: boolean;
  isSavingMyDefaultAgent?: boolean;
  onSetMyDefaultAgent?: (makeDefault: boolean) => void;
  /**
   * The agent's daemon rows (`clientType: "daemon"`), most recently reported
   * first. Null until loaded. Shown to everyone who can open the page.
   */
  daemonVersions?: ReadonlyArray<ActorClientVersion> | null;
  /**
   * Owner only: one `DaemonUpdate` RPC with a fresh grant. `install: false`
   * checks, `install: true` installs. Omitted hides the update controls.
   */
  onDaemonUpdate?: (install: boolean) => Promise<DaemonUpdateOutcome>;
};

const HUMAN_PALETTE = [hai.basalt, hai.slate, hai.sage, hai.onyx];

function avatarInitials(name: string): string {
  const parts = name
    .split(/[\s·]+/)
    .filter(Boolean)
    .slice(0, 2);
  if (parts.length === 0) return name.slice(0, 1).toUpperCase();
  return parts.map((p) => p.charAt(0).toUpperCase()).join("");
}

function hashActorId(actorId: string): number {
  let hash = 0;
  for (let i = 0; i < actorId.length; i += 1) hash = (hash + actorId.charCodeAt(i)) >>> 0;
  return hash;
}

function deriveHeroStyle(actor: Actor, isMe: boolean) {
  if (actor.actorType === "agent") {
    return { background: hai.pebble, foreground: hai.basalt, isSquare: true };
  }
  if (isMe) {
    return { background: hai.cinnabar, foreground: hai.paper, isSquare: false };
  }
  return {
    background: HUMAN_PALETTE[hashActorId(actor.actorId) % HUMAN_PALETTE.length],
    foreground: hai.paper,
    isSquare: false,
  };
}

function deriveKindLabel(actor: Actor): string {
  return actorKindLabelFor(actor, t);
}

function deriveSubtitle(actor: Actor, isMe: boolean): string {
  if (isMe) return t("you");
  if (actor.actorType === "agent") return t("Agent");
  return actor.role ?? t("member");
}

export function ActorDetailScreen({
  actor,
  isLoading,
  isMe,
  agentWorkspaces,
  authorizedHumans,
  authorizedMemberCandidates,
  isCreatingReinvite,
  isGrantingAuthorizedHuman,
  isLoadingAuthorizedHumans,
  isAddingAgentWorkspace,
  isRefreshing,
  isRemoving,
  isRemovingAgentWorkspace,
  isMyDefaultAgent,
  isRevokingAuthorizedHuman,
  isSavingAgentDefaults,
  isSavingMyDefaultAgent,
  isUpdatingAgentVisibility,
  isUpdatingAgentAvatar,
  onEditAgentAvatar,
  onSetMyDefaultAgent,
  onClose,
  onCreateReinvite,
  onGrantAuthorizedHuman,
  onAddAgentWorkspace,
  onMakeAgentPersonal,
  onRefresh,
  onRemoveActor,
  onRemoveAgentWorkspace,
  onRevokeAuthorizedHuman,
  onSelectResource,
  onSelectSession,
  onStartSession,
  onShareAgentToTeam,
  onUpdateAgentDefaults,
  recentSessions,
  resourceCounts,
  memberStats,
  onOpenMemberIdeas,
  daemonVersions,
  onDaemonUpdate,
}: ActorDetailScreenProps) {
  const { t: tHook } = useTranslation();
  // Lists load a small copy; only opening the avatar fetches the original.
  const [avatarViewerUrl, setAvatarViewerUrl] = useState<string | null>(null);
  return (
    <View style={styles.screen}>
      <GlassHeader>
        <View style={styles.headerSlot}>
          {onClose ? <HeaderBackButton onPress={onClose} /> : null}
        </View>
        <Text style={styles.headerTitle}>{tHook("Actor")}</Text>
        <View style={styles.headerSlot} />
      </GlassHeader>

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          onRefresh ? (
            <RefreshControl
              onRefresh={onRefresh}
              refreshing={Boolean(isRefreshing)}
              tintColor={colors.slate}
            />
          ) : undefined
        }
      >
        {isLoading && actor === null ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator color={colors.slate} />
            <Text style={styles.loadingText}>{tHook("Loading actor…")}</Text>
          </View>
        ) : actor === null ? (
          <View style={styles.stateBlock}>
            <Text style={styles.stateTitle}>{tHook("Actor not found")}</Text>
            <Text style={styles.stateBody}>
              {tHook("The actor may have been removed from this team.")}
            </Text>
          </View>
        ) : (
          <>
            <HeroCard
              actor={actor}
              isMe={isMe}
              isUpdatingAvatar={Boolean(isUpdatingAgentAvatar)}
              onEditAvatar={onEditAgentAvatar}
              onOpenAvatar={setAvatarViewerUrl}
            />

            {onStartSession ? (
              <PrimaryButton
                label={tHook("Start a chat")}
                onPress={onStartSession}
                testID="actorDetail.startSessionButton"
              />
            ) : null}

            {/* Agents count what is installed on them; people count what they
                did. Skills / MCP are an agent's installs — a person has
                neither, and env is the team's number, identical on everybody's
                page (iOS #1568). */}
            {actor.actorType === "member" ? (
              <View style={styles.resourceRow}>
                <View style={styles.resourceCell}>
                  <MemberStatBlock
                    label={tHook("Tokens")}
                    scopeTag={tHook("MONTH")}
                    value={memberStats ? formatTokens(memberStats.tokens) : null}
                  />
                </View>
                <View style={styles.resourceCell}>
                  <View style={styles.resourceDivider} />
                  <MemberStatBlock
                    label={tHook("Ideas")}
                    onPress={onOpenMemberIdeas}
                    value={memberStats ? `${memberStats.ideaCount}` : null}
                  />
                </View>
              </View>
            ) : null}

            {actor.actorType === "agent" && onSelectResource ? (
              <View style={styles.resourceRow}>
                {(["skills", "mcp", "env"] as const).map((kind, index) => (
                  <View key={kind} style={styles.resourceCell}>
                    {index > 0 ? <View style={styles.resourceDivider} /> : null}
                    <ResourceBlock
                      counts={resourceCounts ?? null}
                      kind={kind}
                      onPress={() => onSelectResource(kind)}
                    />
                  </View>
                ))}
              </View>
            ) : null}

            {recentSessions ? (
              <View style={styles.section}>
                <SectionEyebrow
                  label={
                    recentSessions.length > 0
                      ? tHook("RECENT SESSIONS · {{count}}", { count: recentSessions.length })
                      : tHook("RECENT SESSIONS")
                  }
                  style={styles.sectionEyebrow}
                />
                <View style={styles.card}>
                  {recentSessions.length === 0 ? (
                    <Text style={styles.emptyRecent}>{tHook("No recent sessions yet.")}</Text>
                  ) : null}
                  {recentSessions.map((row, index) => {
                    const ts = row.lastMessageAt
                      ? Date.parse(row.lastMessageAt)
                      : 0;
                    const isFresh = ts > 0 && Date.now() - ts < 5 * 60 * 1000;
                    return (
                      <View key={row.sessionId}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={
                            onSelectSession
                              ? () => onSelectSession(row.sessionId)
                              : undefined
                          }
                          style={({ pressed }) => [
                            styles.recentSessionRow,
                            pressed && onSelectSession ? { opacity: 0.7 } : null,
                          ]}
                        >
                          <StatusDot kind={isFresh ? "active" : "muted"} size={8} />
                          <Text numberOfLines={1} style={styles.recentSessionTitle}>
                            {row.title || tHook("Untitled session")}
                          </Text>
                          <Text style={styles.recentSessionTime}>
                            {row.lastMessageAt ? formatRelativeTime(row.lastMessageAt) : "—"}
                          </Text>
                        </Pressable>
                        {index < recentSessions.length - 1 ? <Hairline /> : null}
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={styles.section}>
              <SectionEyebrow label={tHook("INFO")} style={styles.sectionEyebrow} />
              <View style={styles.card}>
                <DetailRow label={tHook("Name")} value={actor.displayName} />
                <Hairline />
                <DetailRow label={tHook("Kind")} value={deriveKindLabel(actor)} />
                {actor.actorType === "member" ? (
                  <>
                    <Hairline />
                    <DetailRow label={tHook("Role")} value={actor.role ?? tHook("member")} />
                    <Hairline />
                    <StatusRow label={tHook("Status")} status={actor.memberStatus} />
                    {actor.email ? (
                      <>
                        <Hairline />
                        <DetailRow label={tHook("Email")} selectable value={actor.email} />
                      </>
                    ) : null}
                    {actor.phone ? (
                      <>
                        <Hairline />
                        <DetailRow label={tHook("Phone")} selectable value={actor.phone} />
                      </>
                    ) : null}
                  </>
                ) : (
                  <>
                    <Hairline />
                    <DetailRow
                      label={tHook("Agent type")}
                      value={actor.defaultAgentType ?? actor.agentTypes[0] ?? "—"}
                    />
                    <Hairline />
                    <StatusRow label={tHook("Status")} status={actor.agentStatus} />
                    <Hairline />
                    <DetailRow
                      label={tHook("Visibility")}
                      value={actor.visibility === "personal" ? tHook("Personal") : tHook("Team")}
                    />
                  </>
                )}
                <Hairline />
                <DetailRow
                  label={tHook("Online")}
                  value={isActorOnline(actor) ? tHook("Yes") : tHook("No")}
                />
                <Hairline />
                <DetailRow label={tHook("Joined")} value={formatJoined(actor.createdAt)} />
              </View>
            </View>

            {actor.actorType === "agent" ? (
              <AgentDaemonSection
                // A fresh actor starts with no stale check result.
                key={actor.actorId}
                onDaemonUpdate={onDaemonUpdate}
                versions={daemonVersions ?? null}
              />
            ) : null}

            {actor.actorType === "agent" && onSetMyDefaultAgent ? (
              <View style={styles.section}>
                <SectionEyebrow label={tHook("MY DEFAULT")} style={styles.sectionEyebrow} />
                <View style={styles.card}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={Boolean(isSavingMyDefaultAgent)}
                    onPress={() => onSetMyDefaultAgent(!isMyDefaultAgent)}
                    style={({ pressed }) => [
                      styles.managementRow,
                      pressed && !isSavingMyDefaultAgent ? styles.managementRowPressed : null,
                      isSavingMyDefaultAgent ? styles.managementRowDisabled : null,
                    ]}
                  >
                    <Ionicons
                      color={isMyDefaultAgent ? hai.cinnabar : hai.slate}
                      name={isMyDefaultAgent ? "star" : "star-outline"}
                      size={18}
                    />
                    <View style={styles.managementBody}>
                      <Text style={styles.neutralActionTitle}>
                        {isMyDefaultAgent ? tHook("Your default agent") : tHook("Not your default")}
                      </Text>
                      <Text style={styles.managementHelper}>
                        {tHook("Your personal default agent — pre-selected when you start a new session.")}
                      </Text>
                    </View>
                    {isSavingMyDefaultAgent ? (
                      <ActivityIndicator color={colors.slate} />
                    ) : (
                      <Text style={styles.optionChipText}>
                        {isMyDefaultAgent ? tHook("Remove") : tHook("Set as default")}
                      </Text>
                    )}
                  </Pressable>
                </View>
              </View>
            ) : null}

            {actor.actorType === "agent" ? (
              <>
                <AgentDefaultsSection
                  actor={actor}
                  isSaving={Boolean(isSavingAgentDefaults)}
                  onUpdate={onUpdateAgentDefaults}
                  workspaces={agentWorkspaces ?? []}
                />
                <AgentWorkspacesSection
                  actor={actor}
                  isAdding={Boolean(isAddingAgentWorkspace)}
                  isRemoving={Boolean(isRemovingAgentWorkspace)}
                  onAdd={onAddAgentWorkspace}
                  onRemove={onRemoveAgentWorkspace}
                  workspaces={(agentWorkspaces ?? []).filter(
                    (workspace) => workspace.agentId === actor.actorId,
                  )}
                />
                <AuthorizedMembersSection
                  candidates={authorizedMemberCandidates ?? []}
                  humans={authorizedHumans ?? []}
                  isGranting={Boolean(isGrantingAuthorizedHuman)}
                  isLoading={Boolean(isLoadingAuthorizedHumans)}
                  isRevoking={Boolean(isRevokingAuthorizedHuman)}
                  onGrant={onGrantAuthorizedHuman}
                  onRevoke={onRevokeAuthorizedHuman}
                />
                {onShareAgentToTeam || onMakeAgentPersonal ? (
                  <AgentVisibilitySection
                    actor={actor}
                    isUpdating={Boolean(isUpdatingAgentVisibility)}
                    onMakePersonal={onMakeAgentPersonal}
                    onShareToTeam={onShareAgentToTeam}
                  />
                ) : null}
              </>
            ) : null}

            {onCreateReinvite ? (
              <View style={styles.section}>
                <SectionEyebrow label={tHook("RE-INVITE")} style={styles.sectionEyebrow} />
                <View style={styles.card}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={Boolean(isCreatingReinvite)}
                    onPress={onCreateReinvite}
                    style={({ pressed }) => [
                      styles.managementRow,
                      pressed && !isCreatingReinvite ? styles.managementRowPressed : null,
                      isCreatingReinvite ? styles.managementRowDisabled : null,
                    ]}
                  >
                    <Ionicons color={hai.basalt} name="link-outline" size={18} />
                    <View style={styles.managementBody}>
                      <Text style={styles.neutralActionTitle}>
                        {actor.actorType === "agent"
                          ? tHook("Regenerate invite link")
                          : tHook("Generate re-invite link")}
                      </Text>
                      <Text style={styles.managementHelper}>
                        {actor.actorType === "agent"
                          ? tHook("Use this if the daemon needs to pair again.")
                          : tHook("Useful for anonymous members who lost access.")}
                      </Text>
                    </View>
                    {isCreatingReinvite ? <ActivityIndicator color={colors.slate} /> : null}
                  </Pressable>
                </View>
              </View>
            ) : null}

            {onRemoveActor ? (
              <View style={styles.section}>
                <SectionEyebrow label={tHook("MANAGEMENT")} style={styles.sectionEyebrow} />
                <View style={styles.card}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={Boolean(isRemoving)}
                    onPress={onRemoveActor}
                    style={({ pressed }) => [
                      styles.managementRow,
                      pressed && !isRemoving ? styles.managementRowPressed : null,
                      isRemoving ? styles.managementRowDisabled : null,
                    ]}
                  >
                    <Ionicons color={hai.cinnabar} name="trash-outline" size={18} />
                    <View style={styles.managementBody}>
                      <Text style={styles.managementTitle}>{tHook("Remove from team")}</Text>
                      <Text style={styles.managementHelper}>
                        {tHook("Revokes this actor's access and removes it from team lists.")}
                      </Text>
                    </View>
                    {isRemoving ? <ActivityIndicator color={colors.slate} /> : null}
                  </Pressable>
                </View>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
      <ImageLightbox onClose={() => setAvatarViewerUrl(null)} url={avatarViewerUrl} />
    </View>
  );
}

function HeroCard({
  actor,
  isMe,
  isUpdatingAvatar,
  onEditAvatar,
  onOpenAvatar,
}: {
  actor: Actor;
  isMe: boolean;
  isUpdatingAvatar: boolean;
  onEditAvatar?: () => void;
  onOpenAvatar: (url: string) => void;
}) {
  const { t } = useTranslation();
  const style = deriveHeroStyle(actor, isMe);
  const initials = avatarInitials(actor.displayName);
  const online = isActorOnline(actor);
  const radius = style.isSquare ? 16 : 999;
  return (
    <View style={styles.hero}>
      <Pressable
        accessibilityRole={actor.avatarUrl ? "imagebutton" : undefined}
        disabled={!actor.avatarUrl}
        onPress={() => {
          if (actor.avatarUrl) onOpenAvatar(actor.avatarUrl);
        }}
        style={[styles.heroAvatar, { backgroundColor: style.background, borderRadius: radius }]}
        testID="actorDetail.heroAvatar"
      >
        {actor.avatarUrl ? (
          <AvatarImage
            size={72}
            style={{ borderRadius: radius, height: 72, width: 72 }}
            uri={actor.avatarUrl}
          />
        ) : (
          <Text style={[styles.heroAvatarText, { color: style.foreground }]}>{initials}</Text>
        )}
      </Pressable>

      <View style={styles.heroBody}>
        <Text numberOfLines={1} style={styles.heroName}>
          {actor.displayName}
        </Text>
        <View style={styles.heroStatusRow}>
          <View
            style={[
              styles.heroDot,
              { backgroundColor: online ? hai.sage : hai.slate },
            ]}
          />
          <Text style={styles.heroStatus}>{online ? t("Online") : t("Offline")}</Text>
          <Text style={styles.heroSeparator}>·</Text>
          <Text style={styles.heroKind}>{deriveKindLabel(actor)}</Text>
        </View>
        {onEditAvatar ? (
          isUpdatingAvatar ? (
            <ActivityIndicator color={colors.slate} style={styles.heroEditAvatar} />
          ) : (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={onEditAvatar}
              style={({ pressed }) => [styles.heroEditAvatar, pressed ? { opacity: 0.6 } : null]}
              testID="actorDetail.changeAgentAvatar"
            >
              <Text style={styles.heroEditAvatarText}>{t("Change Photo")}</Text>
            </Pressable>
          )
        ) : null}
      </View>
    </View>
  );
}

/**
 * One of the three team-resource counts. Skills and MCP are this actor's
 * installs; env is the team's set and reads the same on every actor's page.
 * The TEAM tag carries that difference — without it three side-by-side numbers
 * imply one scope.
 */
function ResourceBlock({
  counts,
  kind,
  onPress,
}: {
  counts: TeamResourceCounts | null;
  kind: TeamResourceKind;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.resourceBlock, pressed ? { opacity: 0.7 } : null]}
    >
      {counts ? (
        <Text style={styles.statValue}>{resourceCount(counts, kind)}</Text>
      ) : (
        // Placeholder rather than 0: a real zero and "not loaded yet" mean
        // different things here.
        <Text style={[styles.statValue, styles.resourcePlaceholder]}>—</Text>
      )}
      <View style={styles.resourceLabelRow}>
        <Text style={styles.statLabel}>{kind.toUpperCase()}</Text>
        {isActorScopedResource(kind) ? null : (
          <View style={styles.teamTag}>
            <Text style={styles.teamTagText}>{t("TEAM")}</Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

/**
 * One block of a person's stat row — the same shape as `ResourceBlock`. Only
 * blocks with a list behind them are tappable: ideas open a list, a token
 * count is the whole answer. `scopeTag` marks a block whose scope is not "this
 * person, all time" (the MONTH tag on tokens), as TEAM marks env.
 */
function MemberStatBlock({
  label,
  onPress,
  scopeTag,
  value,
}: {
  label: string;
  onPress?: () => void;
  scopeTag?: string;
  value: string | null;
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : undefined}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.resourceBlock,
        pressed && onPress ? { opacity: 0.7 } : null,
      ]}
    >
      {value !== null ? (
        <Text style={styles.statValue}>{value}</Text>
      ) : (
        <Text style={[styles.statValue, styles.resourcePlaceholder]}>—</Text>
      )}
      <View style={styles.resourceLabelRow}>
        <Text style={styles.statLabel}>{label.toUpperCase()}</Text>
        {scopeTag ? (
          <View style={styles.teamTag}>
            <Text style={styles.teamTagText}>{scopeTag}</Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function DetailRow({
  label,
  selectable,
  value,
}: {
  label: string;
  selectable?: boolean;
  value: string;
}) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text numberOfLines={1} selectable={selectable} style={styles.detailValue}>
        {value}
      </Text>
    </View>
  );
}

/** The account status as an icon; the word is left to screen readers. */
function StatusRow({ label, status }: { label: string; status: string | null | undefined }) {
  const { t: tHook } = useTranslation();
  const icon = actorStatusIcon(status, tHook);
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      {icon ? (
        <Ionicons
          accessibilityLabel={icon.label}
          accessible
          color={icon.color}
          name={icon.name}
          size={20}
          testID="actorDetail.statusIcon"
        />
      ) : (
        <Text style={styles.detailValue}>—</Text>
      )}
    </View>
  );
}

function versionLabel(version: string): string {
  return /^v/i.test(version) ? version : `v${version}`;
}

function shortDeviceId(deviceId: string): string {
  return deviceId.length > 8 ? deviceId.slice(0, 8) : deviceId || "—";
}

type DaemonUpdatePhase = "idle" | "checking" | "installing";

/**
 * The agent's daemon version(s) for everyone; for the owner, a check and an
 * install. Each press spends its own grant (they are single-use), so the
 * install after a check mints again rather than reusing the check's.
 */
function AgentDaemonSection({
  onDaemonUpdate,
  versions,
}: {
  onDaemonUpdate?: (install: boolean) => Promise<DaemonUpdateOutcome>;
  versions: ReadonlyArray<ActorClientVersion> | null;
}) {
  const { t: tHook } = useTranslation();
  const [phase, setPhase] = useState<DaemonUpdatePhase>("idle");
  const [outcome, setOutcome] = useState<DaemonUpdateOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = phase !== "idle";
  const newest = versions ? newestDaemonVersion(versions) : null;

  const run = (install: boolean) => {
    if (!onDaemonUpdate || busy) return;
    setPhase(install ? "installing" : "checking");
    setError(null);
    void onDaemonUpdate(install)
      .then((next) => setOutcome(next))
      .catch((err) => {
        setError(
          err instanceof Error && err.message
            ? err.message
            : install
              ? tHook("Couldn't start the daemon update.")
              : tHook("Couldn't check for daemon updates."),
        );
      })
      .finally(() => setPhase("idle"));
  };

  const confirmInstall = (latestVersion: string) => {
    Alert.alert(
      tHook("Update daemon?"),
      tHook(
        "The daemon installs {{version}} and restarts once no turn is running.",
        { version: versionLabel(latestVersion) },
      ),
      [
        { text: tHook("Cancel"), style: "cancel" },
        { text: tHook("Update"), onPress: () => run(true) },
      ],
    );
  };

  return (
    <View style={styles.section}>
      <SectionEyebrow label={tHook("DAEMON")} style={styles.sectionEyebrow} />
      <View style={styles.card}>
        {versions === null ? (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>{tHook("Version")}</Text>
            <ActivityIndicator color={colors.slate} />
          </View>
        ) : versions.length === 0 ? (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>{tHook("Version")}</Text>
            <Text style={styles.detailValue}>{tHook("Not reported")}</Text>
          </View>
        ) : versions.length === 1 ? (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>{tHook("Version")}</Text>
            <Text numberOfLines={1} selectable style={styles.detailValue}>
              {versionLabel(versions[0].version)}
              {versions[0].lastReportedAt ? (
                <Text style={styles.daemonReportedAt}>
                  {`  ${formatRelativeTime(versions[0].lastReportedAt)}`}
                </Text>
              ) : null}
            </Text>
          </View>
        ) : (
          <>
            <DetailRow
              label={tHook("Newest version")}
              selectable
              value={newest ? versionLabel(newest) : "—"}
            />
            {versions.map((row) => (
              <View key={`${row.deviceId}-${row.version}`}>
                <Hairline />
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>
                    {tHook("Device {{id}}", { id: shortDeviceId(row.deviceId) })}
                  </Text>
                  <Text numberOfLines={1} selectable style={styles.detailValue}>
                    {versionLabel(row.version)}
                    {row.lastReportedAt ? (
                      <Text style={styles.daemonReportedAt}>
                        {`  ${formatRelativeTime(row.lastReportedAt)}`}
                      </Text>
                    ) : null}
                  </Text>
                </View>
              </View>
            ))}
          </>
        )}

        {onDaemonUpdate ? (
          <>
            <Hairline />
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => run(false)}
              style={({ pressed }) => [
                styles.managementRow,
                pressed && !busy ? styles.managementRowPressed : null,
                busy ? styles.managementRowDisabled : null,
              ]}
              testID="actorDetail.daemonCheckUpdate"
            >
              <Ionicons color={hai.slate} name="refresh" size={18} />
              <View style={styles.managementBody}>
                <Text style={styles.neutralActionTitle}>{tHook("Check for updates")}</Text>
              </View>
              {phase === "checking" ? <ActivityIndicator color={colors.slate} /> : null}
            </Pressable>

            {outcome?.status === "up_to_date" ? (
              <Text style={styles.daemonStatus}>
                {tHook("Up to date ({{version}})", {
                  version: versionLabel(outcome.currentVersion),
                })}
              </Text>
            ) : null}

            {outcome?.status === "update_available" ? (
              <>
                <Hairline />
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => confirmInstall(outcome.latestVersion)}
                  style={({ pressed }) => [
                    styles.managementRow,
                    pressed && !busy ? styles.managementRowPressed : null,
                    busy ? styles.managementRowDisabled : null,
                  ]}
                  testID="actorDetail.daemonInstallUpdate"
                >
                  <Ionicons color={hai.cinnabar} name="arrow-up-circle-outline" size={18} />
                  <View style={styles.managementBody}>
                    <Text style={styles.neutralActionTitle}>
                      {tHook("Update to {{version}}", {
                        version: versionLabel(outcome.latestVersion),
                      })}
                    </Text>
                    <Text style={styles.managementHelper}>
                      {tHook("Running {{version}}. The daemon restarts once idle.", {
                        version: versionLabel(outcome.currentVersion),
                      })}
                    </Text>
                  </View>
                  {phase === "installing" ? <ActivityIndicator color={colors.slate} /> : null}
                </Pressable>
              </>
            ) : null}

            {outcome?.status === "started" || outcome?.status === "in_progress" ? (
              <Text style={styles.daemonStatus}>
                {tHook("Updating — restarts when idle")}
              </Text>
            ) : null}

            {outcome?.status === "unsupported" ? (
              <View style={styles.daemonStatusBlock}>
                <Text style={styles.daemonStatusTitle}>
                  {tHook("Updates with the desktop app or its installer")}
                </Text>
                {outcome.detail ? (
                  <Text style={styles.managementHelper}>{outcome.detail}</Text>
                ) : null}
              </View>
            ) : null}

            {error ? (
              <Text style={styles.daemonError} testID="actorDetail.daemonUpdateError">
                {error}
              </Text>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

function formatJoined(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function normalizeAgentType(value: string): string {
  if (value === "claude_code" || value === "claude-code") return "claude";
  return value;
}

function agentTypeLabel(value: string): string {
  switch (normalizeAgentType(value)) {
    case "opencode":
      return "OpenCode";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "claude":
      return "Claude";
    default:
      return value;
  }
}

function supportedAgentTypes(actor: Actor): string[] {
  const normalized = actor.agentTypes.map(normalizeAgentType);
  const unique = Array.from(new Set(normalized));
  if (unique.length > 0) return unique;
  return actor.defaultAgentType ? [normalizeAgentType(actor.defaultAgentType)] : [];
}

function workspaceLabel(workspace: AgentWorkspaceChoice): string {
  return workspace.name?.trim() || workspace.path?.trim() || workspace.id;
}

function AgentDefaultsSection({
  actor,
  isSaving,
  onUpdate,
  workspaces,
}: {
  actor: Actor;
  isSaving: boolean;
  onUpdate?: (patch: {
    defaultWorkspaceId?: string | null;
    defaultAgentType?: string | null;
  }) => void;
  workspaces: ReadonlyArray<AgentWorkspaceChoice>;
}) {
  const { t } = useTranslation();
  const typeChoices = supportedAgentTypes(actor);
  const selectedType = normalizeAgentType(
    actor.defaultAgentType ?? actor.agentTypes[0] ?? "",
  );
  return (
    <View style={styles.section}>
      <SectionEyebrow label={t("DEFAULTS")} style={styles.sectionEyebrow} />
      <View style={styles.card}>
        <View style={styles.optionBlock}>
          <Text style={styles.optionLabel}>{t("Default workspace")}</Text>
          {workspaces.length === 0 ? (
            <Text style={styles.optionEmpty}>{t("No active workspaces yet.")}</Text>
          ) : (
            <View style={styles.chipWrap}>
              {workspaces.map((workspace) => {
                const selected = actor.defaultWorkspaceId === workspace.id;
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isSaving, selected }}
                    disabled={isSaving || !onUpdate || selected}
                    key={workspace.id}
                    onPress={() => onUpdate?.({ defaultWorkspaceId: workspace.id })}
                    style={[
                      styles.optionChip,
                      selected ? styles.optionChipSelected : null,
                      isSaving ? styles.optionChipDisabled : null,
                    ]}
                  >
                    {/* Full path, not the folder name: two checkouts ending
                        in the same folder are otherwise indistinguishable. */}
                    <Text
                      numberOfLines={3}
                      style={[
                        styles.optionChipText,
                        selected ? styles.optionChipTextSelected : null,
                      ]}
                    >
                      {workspacePathLabel(workspace)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>
        <Hairline />
        <View style={styles.optionBlock}>
          <Text style={styles.optionLabel}>{t("Agent type")}</Text>
          {typeChoices.length === 0 ? (
            <Text style={styles.optionEmpty}>{t("No supported agent type reported.")}</Text>
          ) : (
            <View style={styles.chipWrap}>
              {typeChoices.map((agentType) => {
                const selected = selectedType === agentType;
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isSaving, selected }}
                    disabled={isSaving || !onUpdate || selected}
                    key={agentType}
                    onPress={() => onUpdate?.({ defaultAgentType: agentType })}
                    style={[
                      styles.optionChip,
                      selected ? styles.optionChipSelected : null,
                      isSaving ? styles.optionChipDisabled : null,
                    ]}
                  >
                    <Text
                      style={[
                        styles.optionChipText,
                        selected ? styles.optionChipTextSelected : null,
                      ]}
                    >
                      {agentTypeLabel(agentType)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          {isSaving ? <Text style={styles.optionEmpty}>{t("Saving…")}</Text> : null}
        </View>
      </View>
    </View>
  );
}

function AgentWorkspacesSection({
  actor,
  isAdding,
  isRemoving,
  onAdd,
  onRemove,
  workspaces,
}: {
  actor: Actor;
  isAdding: boolean;
  isRemoving: boolean;
  onAdd?: (path: string) => void;
  onRemove?: (workspaceId: string) => void;
  workspaces: ReadonlyArray<AgentWorkspaceChoice>;
}) {
  const { t } = useTranslation();
  const [path, setPath] = useState("");
  // An agent's daemon is addressed by its actor id; routing is available
  // whenever this is an agent actor.
  const canRoute = actor.actorType === "agent";
  const canAdd = Boolean(onAdd) && canRoute && path.trim().length > 0 && !isAdding;
  return (
    <View style={styles.section}>
      <SectionEyebrow
        label={t("WORKSPACES · {{count}}", { count: workspaces.length })}
        style={styles.sectionEyebrow}
      />
      <View style={styles.card}>
        {workspaces.length === 0 ? (
          <Text style={styles.optionEmptyPadded}>{t("No daemon workspaces linked yet.")}</Text>
        ) : (
          workspaces.map((workspace, index) => (
            <View key={workspace.id}>
              <View style={styles.workspaceRow}>
                <View style={styles.authorizedBody}>
                  <Text style={styles.authorizedName}>{workspaceLabel(workspace)}</Text>
                  <Text ellipsizeMode="middle" numberOfLines={1} style={styles.workspacePath}>
                    {workspace.path ?? workspace.id}
                  </Text>
                </View>
                {onRemove ? (
                  <Pressable
                    accessibilityLabel={t("Remove {{value}}", { value: workspaceLabel(workspace) })}
                    accessibilityRole="button"
                    disabled={isRemoving || !canRoute}
                    hitSlop={6}
                    onPress={() => onRemove(workspace.id)}
                    style={isRemoving || !canRoute ? styles.optionChipDisabled : null}
                  >
                    <Ionicons color={hai.cinnabar} name="trash-outline" size={19} />
                  </Pressable>
                ) : null}
              </View>
              {index < workspaces.length - 1 ? <Hairline /> : null}
            </View>
          ))
        )}
        {onAdd ? (
          <>
            <Hairline />
            <View style={styles.workspaceAddRow}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                editable={!isAdding && canRoute}
                onChangeText={setPath}
                placeholder={t("/Users/me/project")}
                placeholderTextColor={colors.slate}
                selectionColor={colors.cinnabar}
                style={styles.workspaceInput}
                value={path}
              />
              <Pressable
                accessibilityRole="button"
                disabled={!canAdd}
                onPress={() => {
                  const next = path.trim();
                  if (!next) return;
                  onAdd(next);
                  setPath("");
                }}
                style={[
                  styles.optionChip,
                  canAdd ? styles.workspaceAddButton : styles.optionChipDisabled,
                ]}
              >
                <Text
                  style={[
                    styles.optionChipText,
                    canAdd ? styles.workspaceAddButtonText : null,
                  ]}
                >
                  {isAdding ? t("Adding…") : t("Add")}
                </Text>
              </Pressable>
            </View>
            {!canRoute ? (
              <Text style={styles.workspaceHint}>
                {t("Daemon routing is unavailable for this actor.")}
              </Text>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

function AuthorizedMembersSection({
  candidates,
  humans,
  isGranting,
  isLoading,
  isRevoking,
  onGrant,
  onRevoke,
}: {
  candidates: ReadonlyArray<Actor>;
  humans: ReadonlyArray<AgentAuthorizedHuman>;
  isGranting: boolean;
  isLoading: boolean;
  isRevoking: boolean;
  onGrant?: (memberActorId: string) => void;
  onRevoke?: (memberActorId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.section}>
      <SectionEyebrow
        label={t("AUTHORIZED MEMBERS · {{count}}", { count: humans.length })}
        style={styles.sectionEyebrow}
      />
      <View style={styles.card}>
        {isLoading ? (
          <View style={styles.loadingRowInline}>
            <ActivityIndicator color={colors.slate} />
            <Text style={styles.optionEmpty}>{t("Loading authorized members…")}</Text>
          </View>
        ) : humans.length === 0 ? (
          <Text style={styles.optionEmptyPadded}>{t("No members authorized yet.")}</Text>
        ) : (
          humans.map((human, index) => (
            <View key={human.id}>
              <View style={styles.authorizedRow}>
                <View style={styles.authorizedBody}>
                  <Text style={styles.authorizedName}>{human.displayName}</Text>
                  <Text style={styles.authorizedMeta}>{human.permissionLevel}</Text>
                </View>
                {onRevoke ? (
                  <Pressable
                    accessibilityLabel={t("Revoke {{value}}", { value: human.displayName })}
                    accessibilityRole="button"
                    disabled={isRevoking}
                    hitSlop={6}
                    onPress={() => onRevoke(human.id)}
                    style={isRevoking ? styles.optionChipDisabled : null}
                  >
                    <Ionicons color={hai.cinnabar} name="remove-circle-outline" size={20} />
                  </Pressable>
                ) : null}
              </View>
              {index < humans.length - 1 ? <Hairline /> : null}
            </View>
          ))
        )}
      </View>
      {onGrant ? (
        <View style={styles.card}>
          <View style={styles.optionBlock}>
            <Text style={styles.optionLabel}>{t("Add prompt access")}</Text>
            {candidates.length === 0 ? (
              <Text style={styles.optionEmpty}>{t("All team members are already authorized.")}</Text>
            ) : (
              <View style={styles.chipWrap}>
                {candidates.map((candidate) => (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isGranting}
                    key={candidate.actorId}
                    onPress={() => onGrant(candidate.actorId)}
                    style={[
                      styles.optionChip,
                      isGranting ? styles.optionChipDisabled : null,
                    ]}
                  >
                    <Text style={styles.optionChipText}>{candidate.displayName}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function AgentVisibilitySection({
  actor,
  isUpdating,
  onMakePersonal,
  onShareToTeam,
}: {
  actor: Actor;
  isUpdating: boolean;
  onMakePersonal?: () => void;
  onShareToTeam?: () => void;
}) {
  const { t } = useTranslation();
  const isPersonal = actor.visibility === "personal";
  const action = isPersonal ? onShareToTeam : onMakePersonal;
  return (
    <View style={styles.section}>
      <SectionEyebrow label={t("VISIBILITY")} style={styles.sectionEyebrow} />
      <View style={styles.card}>
        <Pressable
          accessibilityRole="button"
          disabled={isUpdating || !action}
          onPress={action}
          style={({ pressed }) => [
            styles.managementRow,
            pressed && !isUpdating ? styles.managementRowPressed : null,
            isUpdating || !action ? styles.managementRowDisabled : null,
          ]}
        >
          <Ionicons
            color={hai.basalt}
            name={isPersonal ? "people-outline" : "person-outline"}
            size={18}
          />
          <View style={styles.managementBody}>
            <Text style={styles.neutralActionTitle}>
              {isPersonal ? t("Share to team") : t("Make personal")}
            </Text>
            <Text style={styles.managementHelper}>
              {isPersonal
                ? t("Team members can discover this agent after sharing.")
                : t("Only the owner keeps access after making it personal.")}
            </Text>
          </View>
          {isUpdating ? <ActivityIndicator color={colors.slate} /> : null}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  content: {
    gap: spacing.lg,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    // The glass header is pinned above this, so make room for it.
    paddingTop: GLASS_HEADER_HEIGHT + spacing.lg,
  },
  authorizedBody: {
    flex: 1,
    gap: 2,
  },
  authorizedMeta: {
    color: colors.slate,
    textTransform: "capitalize",
    ...typography.caption,
  },
  authorizedName: {
    color: colors.onyx,
    ...typography.body,
  },
  authorizedRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.xs,
  },
  detailLabel: {
    color: colors.basalt,
    ...typography.body,
  },
  daemonError: {
    color: hai.cinnabar,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.md,
    ...typography.caption,
  },
  daemonReportedAt: {
    color: colors.slate,
    ...typography.caption,
  },
  daemonStatus: {
    color: colors.basalt,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.md,
    ...typography.caption,
  },
  daemonStatusBlock: {
    gap: 2,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.md,
  },
  daemonStatusTitle: {
    color: colors.basalt,
    ...typography.caption,
    fontWeight: "600",
  },
  detailRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  detailValue: {
    color: colors.onyx,
    ...typography.body,
  },
  recentSessionRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  recentSessionTime: {
    color: colors.slate,
    ...typography.caption,
  },
  recentSessionTitle: {
    color: colors.onyx,
    flex: 1,
    ...typography.body,
  },
  emptyRecent: {
    color: colors.slate,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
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
  hero: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: spacing.md,
    padding: spacing.lg,
  },
  heroAvatar: {
    alignItems: "center",
    height: 72,
    justifyContent: "center",
    width: 72,
  },
  heroAvatarText: {
    fontSize: 22,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  heroBody: {
    flex: 1,
    gap: 6,
  },
  heroDot: {
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  heroEditAvatar: {
    alignSelf: "flex-start",
  },
  heroEditAvatarText: {
    color: hai.cinnabar,
    ...typography.caption,
    fontWeight: "600",
  },
  heroKind: {
    color: colors.slate,
    ...typography.caption,
  },
  heroName: {
    color: colors.onyx,
    ...typography.cardTitle,
  },
  heroSeparator: {
    color: colors.slate,
    ...typography.caption,
  },
  heroStatus: {
    color: colors.basalt,
    ...typography.caption,
  },
  heroStatusRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 6,
  },
  loadingRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  loadingText: {
    color: colors.basalt,
    ...typography.secondaryBody,
  },
  loadingRowInline: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  managementBody: {
    flex: 1,
    gap: 2,
  },
  managementHelper: {
    color: colors.slate,
    ...typography.caption,
  },
  managementRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  managementRowDisabled: {
    opacity: 0.5,
  },
  managementRowPressed: {
    opacity: 0.75,
  },
  managementTitle: {
    color: hai.cinnabar,
    ...typography.body,
    fontWeight: "700",
  },
  neutralActionTitle: {
    color: colors.onyx,
    ...typography.body,
    fontWeight: "700",
  },
  optionBlock: {
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  optionChip: {
    backgroundColor: hai.pebble,
    borderColor: colors.hairline,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  optionChipDisabled: {
    opacity: 0.5,
  },
  optionChipSelected: {
    backgroundColor: hai.basalt,
    borderColor: hai.basalt,
  },
  optionChipText: {
    color: hai.basalt,
    ...typography.caption,
    fontWeight: "600",
  },
  optionChipTextSelected: {
    color: hai.paper,
  },
  optionEmpty: {
    color: colors.slate,
    ...typography.caption,
  },
  optionEmptyPadded: {
    color: colors.slate,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    ...typography.caption,
  },
  optionLabel: {
    color: colors.onyx,
    ...typography.body,
    fontWeight: "700",
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  section: {
    gap: spacing.sm,
  },
  sectionEyebrow: {
    paddingHorizontal: spacing.xs,
  },
  stateBlock: {
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  stateBody: {
    color: colors.basalt,
    ...typography.secondaryBody,
  },
  stateTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
  },
  resourceBlock: {
    alignItems: "center",
    gap: 2,
    paddingVertical: spacing.md,
  },
  resourceCell: {
    flex: 1,
    position: "relative",
  },
  resourceDivider: {
    backgroundColor: colors.hairline,
    bottom: spacing.md,
    left: 0,
    position: "absolute",
    top: spacing.md,
    width: StyleSheet.hairlineWidth,
  },
  resourceLabelRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 3,
  },
  resourcePlaceholder: {
    color: colors.slate,
  },
  resourceRow: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    overflow: "hidden",
  },
  teamTag: {
    backgroundColor: hai.pebble,
    borderRadius: radii.hairline,
    paddingHorizontal: 3,
    paddingVertical: 1,
  },
  teamTagText: {
    color: hai.basalt,
    fontSize: 8,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  statLabel: {
    color: colors.slate,
    ...typography.monoMeta,
  },
  statValue: {
    color: colors.onyx,
    fontSize: 22,
    fontWeight: "700",
  },
  workspaceAddButton: {
    backgroundColor: hai.basalt,
    borderColor: hai.basalt,
  },
  workspaceAddButtonText: {
    color: hai.paper,
  },
  workspaceAddRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  workspaceHint: {
    color: colors.slate,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.md,
    ...typography.caption,
  },
  workspaceInput: {
    color: colors.onyx,
    flex: 1,
    padding: 0,
    ...typography.monoMeta,
  },
  // Not `authorizedMeta`: that capitalizes role names, and a path is
  // case-sensitive — "/private/tmp/…" rendered as "/Private/Tmp/…".
  workspacePath: {
    color: colors.slate,
    ...typography.caption,
  },
  workspaceRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
});

export default ActorDetailScreen;
