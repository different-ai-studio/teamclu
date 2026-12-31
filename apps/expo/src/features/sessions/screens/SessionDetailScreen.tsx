import { Ionicons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useWindowTopInset } from "../../../ui/window-insets";

import { Hairline } from "../../../ui/atoms/Hairline";
import { StatusDot } from "../../../ui/atoms/StatusDot";
import { GlassHeader, GLASS_HEADER_HEIGHT } from "../../../ui/GlassHeader";
import { colors, hai, iosType, spacing, typography } from "../../../ui/theme";
import {
  AgentChipBar,
  type AgentChip,
} from "../components/AgentChipBar";
import { ConnectionBannerOverlay } from "../components/ConnectionBannerOverlay";
import { SessionAvatar } from "../components/SessionAvatar";
import { DaySeparator } from "../components/DaySeparator";
import { buildThinkingPreview } from "../components/agent-thinking-presentation";
import { feedLayout, feedTimeMarkerLabel } from "../feed-layout";
import { activeStreamPhase, type ActiveStreamPhase } from "../active-stream-phase";
import { buildMarkdownStyles } from "../components/markdown-styles";
import { TURN_PALETTE } from "../components/markdown-palettes";
import { MessageMarkdown } from "../components/MessageMarkdown";
import { MentionsPopup } from "../components/MentionsPopup";
import {
  applyMention,
  filterMentionCandidates,
  mentionQuery,
  type MentionTarget,
} from "../components/mentions";
import { SessionComposerShell } from "../components/SessionComposerShell";
import {
  FEED_AVATAR_SIZE,
  formatTimestamp,
  isAgentNoteKind,
  isAgentThinkingKind,
  SessionMessageRow,
} from "../components/SessionMessageRow";
import { SessionPlansPanel } from "../components/SessionPlansPanel";
import {
  getOutboxSnapshot,
  subscribeOutbox,
  type OutboxStatus,
} from "../outbox-store";
import {
  getPendingAttachmentSnapshot,
  getUploadingAttachmentSnapshot,
  removePendingAttachment,
  subscribePendingAttachments,
} from "../pending-attachments";
import {
  deriveAgentPlanSnapshots,
  type AgentPlanSnapshot,
} from "../plan-snapshot";
import { SlashCommandsPopup } from "../components/SlashCommandsPopup";
import {
  filterSlashCommands,
  BUILT_IN_SLASH_COMMANDS,
  slashPrefix,
  type SlashCommand,
} from "../components/slash-commands";
import { TodoDock } from "../components/TodoDock";
import type { FeedbackKind } from "../cloud-api";
import type {
  SessionDetailConnectionState,
  SessionDetailControllerState,
} from "../session-detail-controller";
import {
  buildSessionFeedSources,
  feedKeyContainingMessageId,
  type AgentTurnFeedItem,
  type SessionFeedSource,
} from "../session-feed-items";
import { foldToolResults } from "../tool-display";
import { TurnDetailScreen } from "./TurnDetailScreen";
import {
  feedTailStartIndex,
  isFeedNearBottom,
  shouldAutoScrollForNewFeedItem,
  shouldAutoScrollFeed,
  shouldLoadOlderOnStartReached,
} from "../session-feed-scroll";
import {
  formatNewMessageCount,
  getReadPosition,
  positionOnLeave,
  saveReadPosition,
  firstUnreadKey,
  openingUnread,
  type OpeningUnread,
  type ReadPositionRow,
} from "../session-read-position";
import type { SessionMessage, SessionSummary } from "../session-types";
import { errorTone, impactLight, impactMedium, selectionTick, successTone } from "../../../lib/haptics";
import { showActionSheet, type SheetAction } from "../../../ui/action-sheet";
import { showToast } from "../../../ui/Toast";
import { propsEqualIgnoringFunctions } from "../../../lib/memo-props";
import { MessageSelectionBar } from "../components/MessageSelectionBar";
import { SessionSearchBar } from "../components/SessionSearchBar";
import {
  canDeleteSelection,
  composeTranscript,
  displayText,
  feedSearchMatches,
  promptForTurn,
  selectableMessage,
  selectedMessages,
} from "../message-actions";
import { markChatMetric, measureChatMetric } from "../../../lib/telemetry/chat-metrics";
import type { PendingAcpQuestion } from "../pending-questions";
import { AcpQuestionCard } from "../components/AcpQuestionCard";
import { SheetModal } from "../../../ui/SheetModal";
import { t } from "../../../lib/i18n";
import { PressableScale } from "../../../ui/atoms/PressableScale";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Reanimated, {
  cancelAnimation,
  Easing,
  FadeInDown,
  FadeOutDown,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  ZoomIn,
  ZoomOut,
} from "react-native-reanimated";
import { SkeletonRow } from "../../../ui/atoms/SkeletonRow";
import { AvatarImage } from "../../../ui/atoms/AvatarImage";

type SessionDetailRenderableState = SessionDetailControllerState & {
  status: "empty" | "ready" | "error";
  session: SessionSummary;
};

type SessionDetailScreenProps = {
  agentChips?: AgentChip[];
  composerText: string;
  connectionState: SessionDetailConnectionState;
  headerAvatars?: ReadonlyArray<{ actorId: string; avatarUrl?: string | null; initial: string }>;
  isSending: boolean;
  onChangeRuntimeModel?: () => void;
  runtimeInfo?: { status: string; currentModel: string | null } | null;
  isMuted?: boolean;
  mentionPool?: ReadonlyArray<MentionTarget>;
  onAgentInterrupt?: (agentId: string) => void;
  onAgentRemove?: (agentId: string) => void;
  /** The member's own feedback on agent replies, by message id. */
  feedbackByMessageId?: ReadonlyMap<string, FeedbackKind>;
  onFeedback?: (messageId: string, kind: FeedbackKind) => void;
  onAttach?: () => void;
  onBack?: () => void;
  onChangeComposerText: (value: string) => void;
  /** "Ask again" on an agent reply: resend the turn's prompt to that agent. */
  onAskAgain?: (input: { content: string; replyToMessageId: string | null; agentId: string }) => void;
  /** Multi-select "Forward": the route picks the target session. */
  onForwardText?: (text: string) => void;
  /** Multi-select "Delete" (own, persisted messages only). */
  onDeleteMessages?: (messageIds: string[]) => void;
  /** An image pasted from the clipboard, to attach. */
  onPasteImage?: (data: string) => void;
  /**
   * A message to scroll to and highlight on open — the one a tapped push was
   * about. Older pages are pulled until it turns up.
   */
  focusMessageId?: string;
  isRefreshing?: boolean;
  onClearReply?: () => void;
  onDeleteMessage?: (messageId: string) => void;
  onEditMessage?: (messageId: string, currentContent: string) => void;
  onGrantPermission?: (requestId: string, message: SessionMessage) => void;
  onDenyPermission?: (requestId: string, message: SessionMessage) => void;
  /** Pull the page of history before the oldest message on screen. */
  onLoadOlder?: () => void;
  resolvedPermissionsByRequestId?: ReadonlyMap<string, boolean>;
  onReconnect?: () => void;
  onRefresh?: () => void;
  onOpenMembers?: () => void;
  /** Backfill a turn's daemon-recorded events when its detail is opened. */
  onRequestTurnHistory?: (turnId: string, agentId: string) => void;
  /**
   * A finished turn's recorded trace, by daemon turn id (iOS #1499). When
   * present it replaces what this device streamed: it is the whole turn.
   */
  traceEventsByTurnId?: ReadonlyMap<string, SessionMessage[]>;
  onRetryFailed?: (messageId: string) => void;
  onReplyToMessage?: (messageId: string) => void;
  onSend: () => void;
  onShare?: () => void;
  onToggleMute?: () => void;
  /** Per-session, this device only — grant allow-once requests automatically. */
  autoApprove?: boolean;
  onToggleAutoApprove?: () => void;
  /** Oldest unanswered opencode question; replaces the composer while set. */
  pendingQuestion?: PendingAcpQuestion | null;
  isAnsweringQuestion?: boolean;
  questionErrorMessage?: string | null;
  onAnswerQuestion?: (question: PendingAcpQuestion, answers: string[][]) => void;
  onSkipQuestion?: (question: PendingAcpQuestion) => void;
  ownActorId?: string;
  replyTarget?: { messageId: string; content: string } | null;
  senderAvatars?: ReadonlyMap<string, string | null>;
  /** Optional override for per-actor avatar glyph (e.g. CC/OC/CX). */
  senderAvatarGlyphs?: ReadonlyMap<string, string>;
  senderNames?: ReadonlyMap<string, string>;
  sendErrorMessage: string | null;
  slashCommands?: readonly SlashCommand[];
  state: SessionDetailRenderableState;
  streamingAgentIds?: ReadonlySet<string>;
  todoText?: string;
};

function runtimeStatusKind(
  status: string,
): "active" | "working" | "idle" | "error" | "muted" {
  switch (status.trim().toLowerCase()) {
    case "ready":
    case "idle":
      return "active";
    case "running":
    case "streaming":
      return "working";
    case "spawning":
    case "starting":
      return "idle";
    case "error":
    case "failed":
      return "error";
    case "stopped":
    case "exited":
      return "muted";
    default:
      return "idle";
  }
}

function connectionDescriptor(
  state: SessionDetailConnectionState,
): { dot: "active" | "idle" | "error"; label: string } {
  switch (state) {
    case "connected":
      return { dot: "active", label: t("Live") };
    case "connecting":
      return { dot: "idle", label: t("Connecting") };
    case "disconnected":
    default:
      return { dot: "error", label: t("Offline") };
  }
}

function SessionHeader({
  connectionState,
  headerAvatars,
  isMuted,
  onBack,
  onOpenMembers,
  onShare,
  onSearch,
  onTogglePlans,
  plansPanelOpen,
  onToggleMute,
  autoApprove,
  onToggleAutoApprove,
  session,
}: {
  connectionState: SessionDetailConnectionState;
  headerAvatars?: ReadonlyArray<{ actorId: string; avatarUrl?: string | null; initial: string }>;
  isMuted?: boolean;
  onBack?: () => void;
  onOpenMembers?: () => void;
  onShare?: () => void;
  onSearch?: () => void;
  onTogglePlans?: () => void;
  plansPanelOpen?: boolean;
  onToggleMute?: () => void;
  autoApprove?: boolean;
  onToggleAutoApprove?: () => void;
  session: SessionSummary;
}) {
  const { t: tHook } = useTranslation();
  const title = session.title.trim() || tHook("Untitled session");
  const status = connectionDescriptor(connectionState);

  return (
    <GlassHeader>
      {onBack ? (
        <PressableScale hitSlop={8} onPress={onBack} style={styles.headerSlot}>
          <Ionicons name="chevron-back" size={26} color={colors.onyx} />
        </PressableScale>
      ) : null}
        {headerAvatars && headerAvatars.length > 0 ? (
          <View style={styles.headerAvatars}>
            {headerAvatars.slice(0, 3).map((avatar, index) => (
              <View
                key={avatar.actorId}
                style={[styles.headerAvatarTile, { marginLeft: index === 0 ? 0 : -8 }]}
              >
                {avatar.avatarUrl ? (
                  <AvatarImage size={22} style={styles.headerAvatarImage} uri={avatar.avatarUrl} />
                ) : (
                  <Text style={styles.headerAvatarInitial}>{avatar.initial}</Text>
                )}
              </View>
            ))}
          </View>
        ) : null}
        <View style={styles.headerTitleBlock}>
          <Text numberOfLines={1} style={styles.headerTitle}>
            {title}
          </Text>
          <View style={styles.headerStatus}>
            <StatusDot kind={status.dot} size={6} />
            <Text style={styles.headerStatusLabel}>{status.label}</Text>
            <Text style={styles.headerSeparator}>·</Text>
            <Text style={styles.headerStatusLabel}>
              {session.participantCount}{" "}
              {session.participantCount === 1 ? tHook("actor") : tHook("actors")}
            </Text>
          </View>
        </View>
        {onTogglePlans ? (
          <PressableScale
            accessibilityLabel={plansPanelOpen ? tHook("Hide plans") : tHook("Show plans")}
            accessibilityRole="button"
            hitSlop={8}
            onPress={onTogglePlans}
            style={styles.headerSlot}
          >
            <Ionicons
              color={plansPanelOpen ? colors.cinnabar : colors.onyx}
              name="list-outline"
              size={20}
            />
          </PressableScale>
        ) : null}
        {onShare || onSearch ? (
          // Search and share share one "…" menu, as on iOS, so the header
          // keeps room for the title.
          <PressableScale
            accessibilityLabel={tHook("Conversation options")}
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              const actions: SheetAction[] = [];
              if (onSearch) actions.push({ label: tHook("Search in conversation"), run: onSearch });
              if (onShare) actions.push({ label: tHook("Share"), run: onShare });
              showActionSheet(actions, { cancelLabel: tHook("Cancel") });
            }}
            style={styles.headerSlot}
            testID="session.optionsMenu"
          >
            <Ionicons color={colors.onyx} name="ellipsis-horizontal" size={20} />
          </PressableScale>
        ) : null}
        <PressableScale hitSlop={8} onPress={onOpenMembers} style={styles.headerSlot}>
          <Ionicons
            name="people-outline"
            size={22}
            color={onOpenMembers ? colors.onyx : colors.slate}
          />
        </PressableScale>
        {onToggleMute ? (
          <PressableScale
            accessibilityLabel={isMuted ? tHook("Unmute notifications") : tHook("Mute notifications")}
            accessibilityRole="button"
            hitSlop={8}
            onPress={onToggleMute}
            style={styles.headerSlot}
          >
            <Ionicons
              color={isMuted ? colors.cinnabar : colors.onyx}
              name={isMuted ? "notifications-off-outline" : "notifications-outline"}
              size={20}
            />
          </PressableScale>
        ) : null}
        {onToggleAutoApprove ? (
          <PressableScale
            accessibilityLabel={
              autoApprove ? tHook("Stop auto-approving permissions") : tHook("Auto-approve permissions")
            }
            accessibilityRole="switch"
            accessibilityState={{ checked: Boolean(autoApprove) }}
            hitSlop={8}
            onPress={onToggleAutoApprove}
            style={styles.headerSlot}
          >
            <Ionicons
              color={autoApprove ? colors.cinnabar : colors.onyx}
              name={autoApprove ? "shield-checkmark" : "shield-checkmark-outline"}
              size={20}
            />
          </PressableScale>
      ) : null}
    </GlassHeader>
  );
}

function streamPreview(text: string): string {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

function formatTime(value: string): string {
  return formatTimestamp(value);
}


function runtimeEventBody(message: SessionMessage): string {
  const body = message.content.trim();
  if (message.kind.trim().toLowerCase() === "agent_thinking") {
    return buildThinkingPreview(body, 120);
  }
  if (body) return body;
  return t("Working…");
}

function agentTurnPreview(turn: AgentTurnFeedItem): string {
  const finalBody = turn.finalMessage?.content.trim();
  if (finalBody) return finalBody;
  const streamBody = streamPreview(turn.stream?.text ?? "");
  if (streamBody) return streamBody;
  const lastRuntime = turn.runtimeEvents[turn.runtimeEvents.length - 1];
  if (lastRuntime) return runtimeEventBody(lastRuntime);
  return t("Working…");
}

/** "8s", "1m 20s", "1h 5m": the live row's clock. */
function formatElapsed(seconds: number): string {
  if (seconds < 60) return t("{{value}}s", { value: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("{{m}}m {{s}}s", { m: minutes, s: seconds % 60 });
  return t("{{h}}h {{m}}m", { h: Math.floor(minutes / 60), m: minutes % 60 });
}

/**
 * The one line an agent gets while it is still producing output, as iOS
 * `ActiveStreamCardView`: what it is busy with (a stage, a tool's name, or the
 * tail of the reply it is writing), how long the turn has run, and a stop
 * button. It keeps one height, so agents answering at once stack instead of
 * pushing the feed around; the trace is on the process page.
 */
function ActiveStreamLine({
  elapsedSeconds,
  onStop,
  phase,
  stopLabel,
}: {
  elapsedSeconds: number;
  onStop?: () => void;
  phase: ActiveStreamPhase;
  stopLabel: string;
}) {
  const { t: tHook } = useTranslation();
  const stage =
    phase.kind === "pending"
      ? tHook("Agent loading…")
      : phase.kind === "thinking"
        ? tHook("Thinking…")
        : phase.kind === "tool"
          ? phase.name
            ? tHook("Running {{value}}…", { value: phase.name })
            : tHook("Using a tool")
          : phase.kind === "replying"
            ? tHook("Replying")
            : tHook("Working…");
  return (
    <View style={styles.turnLiveRow}>
      {phase.kind === "pending" ? <TypingDots /> : <StatusDot kind="working" size={7} />}
      <Text numberOfLines={1} style={styles.turnLiveStage}>
        {stage}
      </Text>
      {phase.kind === "replying" ? (
        // The newest words stay in view: truncate the front.
        <Text ellipsizeMode="head" numberOfLines={1} style={styles.turnLiveSnippet}>
          {phase.snippet}
        </Text>
      ) : null}
      <Text style={styles.turnLiveElapsed}>{formatElapsed(elapsedSeconds)}</Text>
      {onStop ? (
        <PressableScale
          accessibilityLabel={stopLabel}
          accessibilityRole="button"
          hitSlop={10}
          onPress={onStop}
          style={styles.turnStopButton}
        >
          <Ionicons color={colors.cinnabarDeep} name="stop" size={10} />
        </PressableScale>
      ) : null}
    </View>
  );
}

/** Three dots that fade in turn, the IM "typing" mark. */
const PERMISSION_GRANTED = { granted: true } as const;
const PERMISSION_DENIED = { granted: false } as const;

/**
 * The decision already made on a permission-request row, or null. Returns
 * shared objects so a row's prop keeps its identity between renders.
 */
function resolvedPermissionFor(
  msg: { kind: string; metadata?: unknown; messageId: string },
  decisions: ReadonlyMap<string, boolean> | undefined,
): { granted: boolean } | null {
  if (!decisions || msg.kind.trim().toLowerCase() !== "permission_request") return null;
  const meta =
    msg.metadata && typeof msg.metadata === "object"
      ? (msg.metadata as Record<string, unknown>)
      : {};
  const requestId =
    (typeof meta.tool_id === "string" && meta.tool_id) ||
    (typeof meta.request_id === "string" && meta.request_id) ||
    msg.messageId;
  const decision = decisions.get(requestId);
  if (decision === undefined) return null;
  return decision ? PERMISSION_GRANTED : PERMISSION_DENIED;
}

/**
 * Three dots that pulse in turn on the UI thread (reanimated), instead of a
 * JS timer stepping their opacity every 400 ms.
 */
function TypingDots() {
  return (
    <View style={styles.typingDots}>
      {[0, 1, 2].map((i) => (
        <TypingDot delay={i * 160} key={i} />
      ))}
    </View>
  );
}

function TypingDot({ delay }: { delay: number }) {
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.value = withDelay(
      delay,
      withRepeat(
        withSequence(
          withTiming(1, { duration: 360, easing: Easing.out(Easing.quad) }),
          withTiming(0, { duration: 360, easing: Easing.in(Easing.quad) }),
        ),
        -1,
      ),
    );
    return () => cancelAnimation(progress);
  }, [delay, progress]);
  const style = useAnimatedStyle(() => ({
    opacity: 0.35 + progress.value * 0.65,
    transform: [{ translateY: -2 * progress.value }],
  }));
  return <Reanimated.View style={[styles.typingDot, style]} />;
}

function agentTurnDetailCount(turn: AgentTurnFeedItem): number {
  return turn.runtimeEvents.length + (turn.stream?.text.trim() ? 1 : 0);
}

/** Who a feed row speaks for, for sender runs; null for system rows. */
function feedSenderId(source: SessionFeedSource, ownActorId?: string | null): string | null {
  if (source.kind === "agentTurn") return source.turn.agentId;
  const kind = source.message.kind.trim().toLowerCase();
  if (
    kind === "permission_request" ||
    kind === "agent_tool_call" ||
    isAgentNoteKind(kind) ||
    isAgentThinkingKind(kind)
  ) {
    return null;
  }
  return source.message.senderActorId || ownActorId || "";
}

function isOwnOutgoingFeedSource(
  source: SessionFeedSource,
  ownActorId?: string | null,
): boolean {
  return Boolean(
    ownActorId &&
      source.kind === "message" &&
      source.message.senderActorId === ownActorId,
  );
}

const turnMarkdown = buildMarkdownStyles(TURN_PALETTE);

function AgentTurnCard({
  onLongPress,
  onOpenDetail,
  onInterrupt,
  feedbackKind = null,
  onFeedback,
  senderAvatarGlyph,
  senderAvatarUrl,
  senderName,
  showsSender = true,
  turn,
}: {
  /** False on a reply that continues this agent's run (`feed-layout`). */
  showsSender?: boolean;
  /** Copy / reply / ask again / select, for a finished reply. */
  onLongPress?: () => void;
  onOpenDetail?: (turn: AgentTurnFeedItem) => void;
  onInterrupt?: (agentId: string) => void;
  /** The member's own 👍/👎 on this turn's final reply. */
  feedbackKind?: FeedbackKind | null;
  onFeedback?: (messageId: string, kind: FeedbackKind) => void;
  senderAvatarGlyph?: string | null;
  senderAvatarUrl?: string | null;
  senderName?: string;
  turn: AgentTurnFeedItem;
}) {
  const { t: tHook } = useTranslation();
  const isLive = turn.isActive && !turn.stream?.isComplete && !turn.finalMessage;
  // The live row's clock: how long this turn has run, so a stalled agent
  // reads differently from a busy one.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isLive) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isLive]);
  const displayName = senderName ?? tHook("Agent");
  const avatarGlyph = senderAvatarGlyph ?? (displayName.charAt(0).toUpperCase() || "AI");
  const preview = agentTurnPreview(turn);
  const detailCount = agentTurnDetailCount(turn);
  const isWorking = turn.isActive && !turn.stream?.isComplete;
  const modelName = turn.finalMessage?.model || turn.stream?.model || null;
  // An IM bubble like everyone else's: face in the left column, "Agent ·
  // model" above on the first reply of a run, the reply inside, and a quiet
  // footer for the trace and thumbs. The old header strip (dot, badge, time,
  // chevron) repeated on every reply; the feed's time markers and a tap on
  // the bubble cover what it said.
  return (
    <View style={styles.turnRow}>
      <View style={styles.turnAvatarSlot}>
        {showsSender ? (
          <SessionAvatar
            activity="quiet"
            faces={[
              {
                actorId: turn.agentId,
                displayName: displayName || avatarGlyph,
                isAgent: true,
                isCurrentUser: false,
                avatarUrl: senderAvatarUrl ?? null,
              },
            ]}
            isGroup={false}
            size={FEED_AVATAR_SIZE}
            squareAgents
            unread={{ kind: "none" }}
          />
        ) : null}
      </View>
      <View style={styles.turnColumn}>
        {showsSender ? (
          <Text numberOfLines={1} style={styles.turnCaption}>
            {displayName}
            {modelName ? <Text style={styles.turnCaptionModel}>{` · ${modelName}`}</Text> : null}
          </Text>
        ) : null}
        <Pressable
          accessibilityHint={tHook("Open agent turn details")}
          accessibilityRole="button"
          delayLongPress={350}
          onLongPress={onLongPress}
          onPress={onOpenDetail ? () => onOpenDetail(turn) : undefined}
          style={({ pressed }) => [
            styles.turnCard,
            turn.isActive ? styles.turnCardActive : null,
            // The live row hugs its line, as iOS; a finished reply fills the column.
            !turn.finalMessage ? styles.turnCardLive : null,
            pressed && onOpenDetail ? styles.turnCardPressed : null,
          ]}
        >
          {turn.finalMessage ? (
            <MessageMarkdown
              definiteWidth
              palette={TURN_PALETTE}
              style={turnMarkdown}
              text={preview || tHook("(empty message)")}
            />
          ) : (
            <ActiveStreamLine
              elapsedSeconds={Math.max(0, Math.floor((nowMs - Date.parse(turn.createdAt)) / 1000))}
              onStop={isWorking && onInterrupt ? () => onInterrupt(turn.agentId) : undefined}
              phase={activeStreamPhase(turn.stream?.text ?? "", turn.runtimeEvents)}
              stopLabel={tHook("Interrupt {{value}}", { value: displayName })}
            />
          )}
          {turn.finalMessage && (detailCount > 0 || (!turn.isActive && onFeedback)) ? (
            <View style={styles.turnFooter}>
              {detailCount > 0 ? (
                <View style={styles.turnDetailRow}>
                  <Ionicons color={colors.slate} name="list-outline" size={12} />
                  <Text style={styles.turnDetailText}>
                    {tHook("Process · {{count}}", { count: detailCount })}
                  </Text>
                </View>
              ) : null}
              <View style={styles.turnFooterSpacer} />
              {/* Completed agent replies are drawn here, not as message rows,
                  so the thumbs (iOS CompletedTurnBubbleView.onFeedback) live
                  here too. */}
              {turn.finalMessage && !turn.isActive && onFeedback ? (
                <View style={styles.turnFeedbackRow}>
                  {(["positive", "negative"] as const).map((kind) => {
                    const active = feedbackKind === kind;
                    const icon = kind === "positive" ? "thumbs-up" : "thumbs-down";
                    const messageId = turn.finalMessage!.messageId;
                    return (
                      <PressableScale
                        accessibilityLabel={kind === "positive" ? tHook("Helpful") : tHook("Not Helpful")}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        hitSlop={8}
                        key={kind}
                        onPress={() => onFeedback(messageId, kind)}
                      >
                        <Ionicons
                          color={active ? hai.cinnabar : colors.slate}
                          name={active ? icon : `${icon}-outline`}
                          size={13}
                        />
                      </PressableScale>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Sheet wrapper around `TurnDetailScreen`.
 *
 * iOS pushes this as a navigation destination; expo-router modals are the
 * closest equivalent that keeps the session underneath alive, which matters —
 * the live MQTT subscription that feeds the trace belongs to that screen.
 */
function AgentTurnDetailModal({
  onClose,
  onDenyPermission,
  onGrantPermission,
  onInterrupt,
  planText,
  senderName,
  turn,
}: {
  onClose: () => void;
  onDenyPermission?: (requestId: string, message: SessionMessage) => void;
  onGrantPermission?: (requestId: string, message: SessionMessage) => void;
  onInterrupt?: (agentId: string) => void;
  planText?: string | null;
  senderName?: string;
  turn: AgentTurnFeedItem | null;
}) {
  return (
    <SheetModal
      onRequestClose={onClose}
      visible={turn !== null}
    >
      {turn ? (
        <TurnDetailScreen
          agentName={senderName ?? t("Agent")}
          onClose={onClose}
          onDenyPermission={onDenyPermission}
          onGrantPermission={onGrantPermission}
          onInterrupt={onInterrupt}
          planText={planText}
          turn={turn}
        />
      ) : null}
    </SheetModal>
  );
}

export function SessionDetailScreen(props: SessionDetailScreenProps) {
  const { t: tHook } = useTranslation();
  const safeAreaInsets = useSafeAreaInsets();
  const windowTopInset = useWindowTopInset();
  // The root layout reserves top, left, and right; this screen pins the
  // composer to the bottom, so it owns the home-indicator / nav-bar strip.
  const bottomInset = safeAreaInsets.bottom;
  const {
    agentChips,
    composerText,
    connectionState,
    headerAvatars,
    isMuted,
    isSending,
    mentionPool,
    onAgentInterrupt,
    onAgentRemove,
    feedbackByMessageId,
    onFeedback,
    onAttach,
    onBack,
    onChangeComposerText,
    onChangeRuntimeModel,
    focusMessageId,
    onAskAgain,
    onForwardText,
    onDeleteMessages,
    onPasteImage,
    onClearReply,
    onDeleteMessage,
    onEditMessage,
    onGrantPermission,
    onDenyPermission,
    onLoadOlder,
    resolvedPermissionsByRequestId,
    onOpenMembers,
    onReconnect,
    onRefresh,
    onRequestTurnHistory,
    traceEventsByTurnId,
    onRetryFailed,
    onReplyToMessage,
    onSend,
    onShare,
    onToggleMute,
    autoApprove,
    onToggleAutoApprove,
    onAnswerQuestion,
    onSkipQuestion,
    pendingQuestion,
    isAnsweringQuestion,
    questionErrorMessage,
    ownActorId,
    replyTarget,
    runtimeInfo,
    isRefreshing,
    senderAvatars,
    senderAvatarGlyphs,
    senderNames,
    sendErrorMessage,
    slashCommands,
    streamingAgentIds,
    todoText,
    state,
  } = props;
  const { session } = state;

  type FeedItem =
    | { kind: "separator"; key: string; label: string }
    | { kind: "message"; key: string; message: SessionMessage; showsSender: boolean }
    | { kind: "agentTurn"; key: string; turn: AgentTurnFeedItem; showsSender: boolean };

  // Pair each `agent_tool_result` with the call it answers, so one row carries
  // both and a failed tool is visibly different from one that succeeded.
  const { resultByToolId, foldedMessageIds } = useMemo(
    () => foldToolResults(state.messages),
    [state.messages],
  );

  // The last running reply here finishing is felt, as 灵光 does when an
  // answer lands — only on the edge from "replying" to "done".
  let liveStreamCount = 0;
  for (const buffer of state.streamingByAgent.values()) {
    if (!buffer.isComplete) liveStreamCount += 1;
  }
  const previousLiveStreamCount = useRef(liveStreamCount);
  useEffect(() => {
    if (previousLiveStreamCount.current > 0 && liveStreamCount === 0) successTone();
    previousLiveStreamCount.current = liveStreamCount;
  }, [liveStreamCount]);

  // A send that fails is felt, not only shown under the composer.
  useEffect(() => {
    if (sendErrorMessage) errorTone();
  }, [sendErrorMessage]);

  // A reply's quoted message, by id — each row used to search every message.
  const messageById = useMemo(
    () => new Map(state.messages.map((message) => [message.messageId, message])),
    [state.messages],
  );

  // Rows are memoized and skip renders, so the callbacks they hold must not
  // capture a stale render: each one reads the current handlers from here.
  const latest = useRef<{
    feedItems: readonly FeedItem[];
    onDeleteMessage: typeof onDeleteMessage;
    onEditMessage: typeof onEditMessage;
    onReplyToMessage: typeof onReplyToMessage;
    onFeedback: typeof onFeedback;
    onRetryFailed: typeof onRetryFailed;
    onGrantPermission: typeof onGrantPermission;
    onDenyPermission: typeof onDenyPermission;
    onAgentInterrupt: typeof onAgentInterrupt;
    showTurnActions: (key: string, turn: AgentTurnFeedItem) => void;
    openTurn: (key: string) => void;
    startSelection: (key: string) => void;
    scrollToIndex: (index: number) => void;
  } | null>(null);

  const feedSources = useMemo(
    () =>
      buildSessionFeedSources(
        state.messages.filter((message) => !foldedMessageIds.has(message.messageId)),
        state.streamingByAgent,
        { ownActorId },
      ),
    [foldedMessageIds, ownActorId, state.messages, state.streamingByAgent],
  );
  const [selectedTurnKey, setSelectedTurnKey] = useState<string | null>(null);
  const selectedTurn = useMemo(() => {
    const source = feedSources.find((item) => item.key === selectedTurnKey);
    if (source?.kind !== "agentTurn") return null;
    const trace = source.turn.daemonTurnId
      ? traceEventsByTurnId?.get(source.turn.daemonTurnId)
      : undefined;
    return trace && trace.length > 0 ? { ...source.turn, runtimeEvents: trace } : source.turn;
  }, [feedSources, selectedTurnKey, traceEventsByTurnId]);

  // Ask the daemon to replay this turn's thinking / tool-call events when the
  // detail opens. Live streams already receive deltas over MQTT and the
  // reducer dedupes overlap, so we don't gate on "do we already have events" —
  // a redundant request is cheaper than a detail view missing the trace.
  const selectedDaemonTurnId = selectedTurn?.daemonTurnId ?? null;
  const selectedTurnAgentId = selectedTurn?.agentId ?? null;
  useEffect(() => {
    if (!onRequestTurnHistory || !selectedDaemonTurnId || !selectedTurnAgentId) return;
    onRequestTurnHistory(selectedDaemonTurnId, selectedTurnAgentId);
  }, [onRequestTurnHistory, selectedDaemonTurnId, selectedTurnAgentId]);

  // IM rhythm: a centred time only after a pause or a new day, and the
  // sender's name and avatar only on the first row of each run.
  const layout = feedLayout(
    feedSources.map((source) => ({
      key: source.key,
      createdAt: source.createdAt,
      senderId: feedSenderId(source, ownActorId),
    })),
  );
  const feedItems: FeedItem[] = [];
  for (const current of feedSources) {
    const marker = layout.markers.get(current.key);
    if (marker) {
      feedItems.push({
        kind: "separator" as const,
        key: `sep:${current.key}`,
        label: feedTimeMarkerLabel(marker, formatTimestamp),
      });
    }
    const showsSender = layout.runStarts.has(current.key);
    if (current.kind === "message") {
      feedItems.push({
        kind: "message",
        key: current.key,
        message: current.message,
        showsSender,
      });
    } else {
      feedItems.push({
        kind: "agentTurn",
        key: current.key,
        turn: current.turn,
        showsSender,
      });
    }
  }

  const hasMessages = feedSources.length > 0;

  const messageListRef = useRef<FlashListRef<FeedItem> | null>(null);
  const feedKeys = feedSources.map((source) => source.key);
  const previousFeedKeys = useRef<string[]>(feedKeys);
  const hasMeasuredFeedLayout = useRef(false);
  // The row to land on when the session opens, instead of the bottom: the
  // message a push pointed at, else the first row others wrote since the
  // reader last read it. Nothing unread opens at the bottom. Cleared once
  // reached or given up on.
  const sessionKey = session.sessionId;
  const [openedUnread] = useState(() =>
    openingUnread({
      localReadAt: getReadPosition(sessionKey)?.readAt,
      serverReadAt: session.lastReadAt,
      hasUnread: Boolean(session.hasUnread),
      unreadCount: session.unreadCount ?? 0,
    }),
  );
  const pendingTarget = useRef<
    | { mode: "focus"; messageId: string; pagesPulled: number }
    | { mode: "unread"; opening: OpeningUnread }
    | null
  >(
    focusMessageId
      ? { mode: "focus", messageId: focusMessageId, pagesPulled: 0 }
      : openedUnread
        ? { mode: "unread", opening: openedUnread }
        : null,
  );
  const openedOnTarget = useRef(pendingTarget.current !== null);
  // The feed lays out from its first row and only then scrolls to where it
  // opens, so it used to show the oldest messages for a moment and jump. It
  // stays transparent until that first scroll has landed (or a short timeout,
  // so it can never stay hidden).
  const [feedRevealed, setFeedRevealed] = useState(false);
  // Fades in once revealed instead of switching on in one frame.
  const feedOpacity = useSharedValue(0);
  useEffect(() => {
    feedOpacity.value = withTiming(feedRevealed ? 1 : 0, { duration: feedRevealed ? 150 : 0 });
  }, [feedRevealed, feedOpacity]);
  const feedFadeStyle = useAnimatedStyle(() => ({ opacity: feedOpacity.value }));
  const revealFeed = () => {
    // Two frames: FlashList applies a scroll on its next layout pass, and
    // showing the list in the same frame flashed the pre-scroll position.
    requestAnimationFrame(() => requestAnimationFrame(() => setFeedRevealed(true)));
  };
  // Opening at the bottom, rows keep growing after the first layout: a
  // native markdown view learns its height a frame after it mounts, so a long
  // reply starts short and then expands. The one scroll to the end on load
  // landed above the real end — halfway through the reply, or flashing
  // between its top and its end. Until the reader touches the list (or
  // FEED_SETTLE_MS passes), every growth goes back to the end and scroll
  // events cannot switch following off; the list shows once the height has
  // held still for FEED_REVEAL_QUIET_MS.
  const feedSettling = useRef(!openedOnTarget.current);
  const revealQuietTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleFeedAtEnd = () => {
    messageListRef.current?.scrollToEnd({ animated: false });
    if (revealQuietTimer.current) clearTimeout(revealQuietTimer.current);
    revealQuietTimer.current = setTimeout(revealFeed, FEED_REVEAL_QUIET_MS);
  };
  useEffect(() => {
    if (!feedSettling.current) return;
    const timer = setTimeout(() => {
      feedSettling.current = false;
    }, FEED_SETTLE_MS);
    return () => {
      clearTimeout(timer);
      if (revealQuietTimer.current) clearTimeout(revealQuietTimer.current);
    };
  }, []);
  const shouldStickToFeedBottom = useRef(!openedOnTarget.current);
  // Opening on the first unread row waits for the network page, since the
  // cache may stop short of it — but only briefly, while the feed is hidden.
  // Waiting for the page (up to FEED_SETTLE_MS) was a blank screen, then the
  // oldest cached rows, then a jump. Past the grace the cache shows at its
  // end, settling there like a plain open, and the page still moves the
  // reader to the first unread row when it lands (unless they dragged).
  const unreadShownAtEnd = useRef(false);
  useEffect(() => {
    if (pendingTarget.current?.mode !== "unread") return;
    const timer = setTimeout(() => {
      if (pendingTarget.current?.mode !== "unread") return;
      unreadShownAtEnd.current = true;
      feedSettling.current = true;
      setTimeout(() => {
        feedSettling.current = false;
      }, FEED_SETTLE_MS);
      // Not laid out yet (or nothing cached): the first content-size change
      // settles it instead.
      if (hasMeasuredFeedLayout.current) settleFeedAtEnd();
    }, UNREAD_PAGE_GRACE_MS);
    return () => clearTimeout(timer);
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const targetSettleUntil = useRef(0);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [newBelowCount, setNewBelowCount] = useState(0);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const visibleKeysRef = useRef<string[]>([]);

  const outboxByMessageId = useSyncExternalStore(
    subscribeOutbox,
    getOutboxSnapshot,
    getOutboxSnapshot,
  );
  const pendingAttachments = useSyncExternalStore(
    subscribePendingAttachments,
    () => getPendingAttachmentSnapshot(state.session.teamId, state.session.sessionId),
    () => getPendingAttachmentSnapshot(state.session.teamId, state.session.sessionId),
  );
  const uploadingAttachments = useSyncExternalStore(
    subscribePendingAttachments,
    () => getUploadingAttachmentSnapshot(state.session.teamId, state.session.sessionId),
    () => getUploadingAttachmentSnapshot(state.session.teamId, state.session.sessionId),
  );

  const planSnapshots = useMemo<AgentPlanSnapshot[]>(
    () =>
      deriveAgentPlanSnapshots(state.messages, (agentId) => {
        return senderNames?.get(agentId) ?? "";
      }),
    [state.messages, senderNames],
  );
  const activeTodoText = todoText ?? planSnapshots[0]?.text ?? "";
  const [plansPanelOpen, setPlansPanelOpen] = useState(true);
  useEffect(() => {
    // Reopen the panel automatically whenever a *new* agent gains an
    // unfinished plan. Doesn't reopen when the same set of agents just
    // updates their items.
    if (planSnapshots.length === 0) return;
    setPlansPanelOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planSnapshots.length]);


  const hasFeedHeader =
    state.isLoadingOlder || (state.canLoadOlder && onLoadOlder !== undefined);

  useEffect(() => {
    // Only growth at the *tail* is a new message to follow. A back-scrolled
    // page also makes the feed longer, and following that would scroll away
    // from the history the user just pulled.
    const tailStart = feedTailStartIndex(previousFeedKeys.current, feedKeys);
    previousFeedKeys.current = feedKeys;
    if (tailStart < 0) return;

    const appended = feedSources.slice(tailStart);
    const hasOwnOutgoingMessage = appended.some((source) =>
      isOwnOutgoingFeedSource(source, ownActorId),
    );
    if (
      shouldAutoScrollForNewFeedItem({
        isOwnOutgoingMessage: hasOwnOutgoingMessage,
        wasNearBottom: shouldStickToFeedBottom.current,
      })
    ) {
      shouldStickToFeedBottom.current = true;
      // New message appended while the user is already following the tail.
      requestAnimationFrame(() => {
        messageListRef.current?.scrollToEnd({ animated: true });
      });
    } else {
      // Reading history: count what arrived below for the jump button.
      setNewBelowCount((count) => count + appended.length);
    }
    // feedKeys is rebuilt every render; the ref comparison above is what makes
    // this idempotent, not the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedSources, ownActorId]);

  const handleFeedScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    // While landing on a target the list is still growing and jumping; a
    // momentary "near the bottom" here would hand control back to the
    // follow-the-tail logic and snap the feed to the end.
    if (pendingTarget.current || Date.now() < targetSettleUntil.current) return;
    if (feedSettling.current) return;
    const nearBottom = isFeedNearBottom({
      contentHeight: contentSize.height,
      offsetY: contentOffset.y,
      viewportHeight: layoutMeasurement.height,
    });
    shouldStickToFeedBottom.current = nearBottom;
    setIsAtBottom(nearBottom);
    if (nearBottom) setNewBelowCount(0);
  };

  // FlashList measures its way to a row it has not laid out yet, so one call
  // lands; VirtualizedList needed a retry loop for that.
  const scrollToFeedIndex = (index: number, viewPosition: number) => {
    if (index < 0) return;
    void messageListRef.current?.scrollToIndex({ animated: false, index, viewPosition });
  };

  const readRows = useMemo<ReadPositionRow[]>(
    () =>
      feedSources.map((source) => ({
        key: source.key,
        createdAt: source.createdAt,
        isOwn: isOwnOutgoingFeedSource(source, ownActorId),
      })),
    [feedSources, ownActorId],
  );

  // Land on the pending target once its row is in the feed. A pushed message
  // older than the loaded page pulls older pages (bounded). The first unread
  // row waits for the network page, since the cache may stop short of it.
  // Anything still missing once history settles falls back to the bottom.
  useEffect(() => {
    const target = pendingTarget.current;
    if (!target || !hasMessages) return;
    const key =
      target.mode === "focus"
        ? feedKeyContainingMessageId(feedSources, target.messageId)
        : state.historySettled
          ? firstUnreadKey(readRows, target.opening)
          : null;
    if (key) {
      pendingTarget.current = null;
      // Shown at the cache's end meanwhile: stop returning there.
      unreadShownAtEnd.current = false;
      feedSettling.current = false;
      targetSettleUntil.current = Date.now() + 1500;
      // Scroll events are ignored while settling, so say "not at the bottom"
      // here; the reader's next scroll corrects it if the target was the end.
      setIsAtBottom(false);
      const index = feedItems.findIndex((item) => item.key === key);
      requestAnimationFrame(() => {
        scrollToFeedIndex(index, target.mode === "focus" ? 0.5 : 0);
        revealFeed();
      });
      if (target.mode === "focus") {
        setHighlightKey(key);
        setTimeout(() => setHighlightKey((current) => (current === key ? null : current)), 2000);
      }
      return;
    }
    if (!state.historySettled || state.isLoadingOlder) return;
    if (target.mode === "focus" && state.canLoadOlder && onLoadOlder && target.pagesPulled < 10) {
      target.pagesPulled += 1;
      onLoadOlder();
      return;
    }
    pendingTarget.current = null;
    shouldStickToFeedBottom.current = true;
    requestAnimationFrame(() => {
      messageListRef.current?.scrollToEnd({ animated: false });
      revealFeed();
    });
    // feedItems is rebuilt from feedSources every render; readRows follows
    // feedSources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedSources, hasMessages, state.historySettled, state.isLoadingOlder, state.canLoadOlder]);

  useEffect(() => {
    if (feedRevealed || !hasMessages) return;
    const timer = setTimeout(() => {
      setFeedRevealed(true);
    }, FEED_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [feedRevealed, hasMessages]);

  // Open-session metrics, once the network page is in.
  const openMeasured = useRef(false);
  useEffect(() => {
    if (openMeasured.current || !state.historySettled) return;
    openMeasured.current = true;
    measureChatMetric("chat.open_session", sessionKey, "rows", readRows.length);
    // An empty session never lays out a feed; its empty state is the frame.
    if (readRows.length === 0) markChatMetric("chat.open_session", sessionKey, "first_frame");
    markChatMetric("chat.open_session", sessionKey, "seeded");
  }, [readRows, sessionKey, state.historySettled]);

  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: ReadonlyArray<{ key: string }> }) => {
      visibleKeysRef.current = viewableItems.map((item) => item.key);
    },
  ).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 10 }).current;

  // Remember where the reader is on the way out (and when backgrounded, in
  // case the app is killed there).
  const readRowsRef = useRef(readRows);
  readRowsRef.current = readRows;
  useEffect(() => {
    const persist = () => {
      if (readRowsRef.current.length === 0) return;
      const next = positionOnLeave({
        previous: getReadPosition(sessionKey),
        rows: readRowsRef.current,
        visibleKeys: visibleKeysRef.current,
        isAtBottom: shouldStickToFeedBottom.current,
      });
      if (next) void saveReadPosition(sessionKey, next);
    };
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") persist();
    });
    return () => {
      subscription.remove();
      persist();
    };
  }, [sessionKey]);

  const jumpToBottom = () => {
    selectionTick();
    shouldStickToFeedBottom.current = true;
    setNewBelowCount(0);
    messageListRef.current?.scrollToEnd({ animated: true });
  };
  const sourceByKey = useMemo(
    () => new Map(feedSources.map((source) => [source.key, source] as const)),
    [feedSources],
  );
  const scrollToKey = (key: string, viewPosition: number) => {
    shouldStickToFeedBottom.current = false;
    scrollToFeedIndex(feedItems.findIndex((item) => item.key === key), viewPosition);
  };

  // Find in conversation (iOS #1709): matches over what is loaded here, the
  // current one centred and highlighted, starting from the newest.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(-1);
  const searchMatches = useMemo(
    () => (searchOpen ? feedSearchMatches(feedSources, searchQuery) : []),
    [feedSources, searchOpen, searchQuery],
  );
  const searchMatchCount = searchMatches.length;
  useEffect(() => {
    setSearchIndex(searchMatchCount - 1);
    // A new query starts again from the newest match; new rows arriving
    // while browsing matches must not move the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, searchQuery]);
  const currentMatchKey = searchMatches[searchIndex] ?? null;
  useEffect(() => {
    if (!searchOpen) return;
    setHighlightKey(currentMatchKey);
    if (currentMatchKey) scrollToKey(currentMatchKey, 0.5);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMatchKey, searchOpen]);
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setHighlightKey(null);
  };

  // Multi-select: copy, forward or delete several messages at once.
  const [selection, setSelection] = useState<ReadonlySet<string> | null>(null);
  const startSelection = (key: string) => {
    selectionTick();
    closeSearch();
    setSelection(new Set([key]));
  };
  const toggleSelected = (key: string) => {
    selectionTick();
    setSelection((previous) => {
      const next = new Set(previous ?? []);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const pickedMessages = useMemo(
    () => (selection ? selectedMessages(feedSources, selection) : []),
    [feedSources, selection],
  );
  const senderLabel = (actorId: string) => senderNames?.get(actorId) ?? tHook("Unknown");
  const transcriptOf = (header?: string) =>
    composeTranscript(
      pickedMessages.map((m) => ({ sender: senderLabel(m.senderActorId), text: displayText(m) })),
      header,
    );
  const selectionCanDelete =
    Boolean(onDeleteMessages) &&
    canDeleteSelection(pickedMessages, ownActorId, (id) => {
      const status = outboxByMessageId.get(id);
      return status === undefined || status === "sent";
    });

  const showTurnActions = (key: string, turn: AgentTurnFeedItem) => {
    const final = turn.finalMessage;
    if (!final || turn.isActive) return;
    impactMedium();
    const actions: SheetAction[] = [
      {
        label: tHook("Copy"),
        run: () => {
          void Clipboard.setStringAsync(displayText(final));
          successTone();
        },
      },
    ];
    if (onReplyToMessage) {
      actions.push({ label: tHook("Reply"), run: () => onReplyToMessage(final.messageId) });
    }
    const prompt = promptForTurn(feedSources, key);
    if (prompt && onAskAgain) {
      // Not a true regenerate: the agent sees its earlier answer in context.
      actions.push({
        label: tHook("Ask again"),
        run: () => {
          impactLight();
          onAskAgain({
            content: prompt.content,
            replyToMessageId: prompt.replyToMessageId || null,
            agentId: turn.agentId,
          });
        },
      });
    }
    actions.push({ label: tHook("Select"), run: () => startSelection(key) });
    showActionSheet(actions, { cancelLabel: tHook("Cancel") });
  };

  latest.current = {
    feedItems,
    onDeleteMessage,
    onEditMessage,
    onReplyToMessage,
    onFeedback,
    onRetryFailed,
    onGrantPermission,
    onDenyPermission,
    onAgentInterrupt,
    showTurnActions,
    openTurn: setSelectedTurnKey,
    startSelection,
    scrollToIndex: (index) =>
      messageListRef.current?.scrollToIndex({ animated: true, index, viewPosition: 0.3 }),
  };

  const wrapRow = (key: string, node: React.ReactNode) => {
    const highlighted = key === highlightKey ? styles.highlightRow : null;
    const source = sourceByKey.get(key);
    if (!selection || !source || !selectableMessage(source)) {
      return <View style={highlighted}>{node}</View>;
    }
    const checked = selection.has(key);
    return (
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        onPress={() => toggleSelected(key)}
        style={[styles.selectRow, highlighted]}
      >
        <View style={[styles.selectCircle, checked ? styles.selectCircleOn : null]}>
          {checked ? <Ionicons color={colors.background} name="checkmark" size={13} /> : null}
        </View>
        <View pointerEvents="none" style={styles.selectRowBody}>
          {node}
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.screen}>
      <SessionHeader
        connectionState={connectionState}
        headerAvatars={headerAvatars}
        isMuted={isMuted}
        onBack={onBack}
        onOpenMembers={onOpenMembers}
        onShare={onShare}
        onSearch={() => {
          setSelection(null);
          setSearchOpen(true);
        }}
        onTogglePlans={
          planSnapshots.length > 0
            ? () => setPlansPanelOpen((value) => !value)
            : undefined
        }
        plansPanelOpen={plansPanelOpen && planSnapshots.length > 0}
        onToggleMute={onToggleMute}
        autoApprove={autoApprove}
        onToggleAutoApprove={onToggleAutoApprove}
        session={session}
      />
      <ConnectionBannerOverlay
        connectionState={connectionState}
        onReconnect={onReconnect}
      />
      {plansPanelOpen && planSnapshots.length > 0 ? (
        <SessionPlansPanel
          onClose={() => setPlansPanelOpen(false)}
          snapshots={planSnapshots}
        />
      ) : null}
      {runtimeInfo ? (
        <Pressable
          accessibilityRole={onChangeRuntimeModel ? "button" : undefined}
          disabled={!onChangeRuntimeModel}
          onPress={onChangeRuntimeModel}
          style={({ pressed }) => [
            styles.runtimeBar,
            pressed && onChangeRuntimeModel ? styles.runtimeBarPressed : null,
          ]}
        >
          <StatusDot kind={runtimeStatusKind(runtimeInfo.status)} size={6} />
          <Text style={styles.runtimeLabel}>
            {tHook("Runtime")} · {runtimeInfo.status}
            {runtimeInfo.currentModel ? ` · ${runtimeInfo.currentModel}` : ""}
          </Text>
          {onChangeRuntimeModel ? (
            <Ionicons color={colors.slate} name="chevron-down" size={12} />
          ) : null}
        </Pressable>
      ) : null}

      {state.status === "error" ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{state.errorMessage}</Text>
        </View>
      ) : null}

      <View style={styles.feed}>
        {hasMessages ? (
          <Reanimated.View style={[styles.feedFade, feedFadeStyle]}>
          <FlashList
            contentContainerStyle={styles.feedContent}
            data={feedItems}
            getItemType={(item) => item.kind}
            // First layout is done: land on the newest row (the initial index
            // aligns its top, not its bottom), and only then show the list.
            onLoad={() => {
              if (!openedOnTarget.current) settleFeedAtEnd();
            }}
            // Open on the newest row: rendering starts there, not at the top.
            initialScrollIndex={
              openedOnTarget.current || feedItems.length === 0 ? undefined : feedItems.length - 1
            }
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.key}
            ListHeaderComponent={
              // Also the retry path: `onStartReached` fires once per content
              // length, so a page that fails to load leaves the gesture spent
              // until the feed changes underneath it.
              !hasFeedHeader ? null : state.isLoadingOlder ? (
                <View style={styles.loadOlder}>
                  <ActivityIndicator color={colors.slate} size="small" />
                </View>
              ) : state.canLoadOlder && onLoadOlder ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={onLoadOlder}
                  style={({ pressed }) => [
                    styles.loadOlder,
                    pressed ? styles.loadOlderPressed : null,
                  ]}
                >
                  <Text style={styles.loadOlderText}>{tHook("Load older messages")}</Text>
                </Pressable>
              ) : null
            }
            // FlashList keeps the rows on screen in place when a page arrives
            // above them by default; following new rows below stays ours
            // (`shouldAutoScrollForNewFeedItem`).
            onStartReached={() => {
              if (
                !onLoadOlder ||
                !shouldLoadOlderOnStartReached({
                  canLoadOlder: state.canLoadOlder,
                  isLoadingOlder: state.isLoadingOlder,
                  wasNearBottom: shouldStickToFeedBottom.current,
                })
              ) {
                return;
              }
              onLoadOlder();
            }}
            onStartReachedThreshold={0.3}
            onContentSizeChange={() => {
              // Opening on a target already positioned the feed; the first
              // layout must not snap it back to the end.
              if (!hasMeasuredFeedLayout.current) {
                markChatMetric("chat.open_session", sessionKey, "first_frame");
              }
              const isInitialLayout = !hasMeasuredFeedLayout.current && !openedOnTarget.current;
              hasMeasuredFeedLayout.current = true;
              // Opening on a pushed message or a saved position, not the end
              // — unless the unread wait ran out and the cache is showing at
              // its end until the page lands.
              if (pendingTarget.current && !unreadShownAtEnd.current) return;
              if (feedSettling.current) {
                settleFeedAtEnd();
                return;
              }
              if (
                shouldAutoScrollFeed({
                  isInitialLayout,
                  wasNearBottom: shouldStickToFeedBottom.current,
                })
              ) {
                messageListRef.current?.scrollToEnd({ animated: false });
              }
            }}
            onScroll={handleFeedScroll}
            onScrollBeginDrag={() => {
              feedSettling.current = false;
              // The reader took over; stop steering toward the saved spot.
              if (pendingTarget.current?.mode === "unread") pendingTarget.current = null;
              targetSettleUntil.current = 0;
            }}
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={viewabilityConfig}
            refreshControl={
              onRefresh ? (
                <RefreshControl
                  onRefresh={onRefresh}
                  refreshing={Boolean(isRefreshing)}
                  tintColor={colors.slate}
                />
              ) : undefined
            }
            ref={messageListRef}
            extraData={`${highlightKey ?? ""}|${selection ? [...selection].join(",") : "-"}`}
            scrollEventThrottle={80}
            renderItem={({ item }) => {
              if (item.kind === "separator") {
                return <DaySeparator label={item.label} />;
              }
              const live = () => latest.current!;
              if (item.kind === "agentTurn") {
                return wrapRow(
                  item.key,
                  <MemoAgentTurnCard
                    onLongPress={
                      selection ? undefined : () => live().showTurnActions(item.key, item.turn)
                    }
                    onOpenDetail={() => live().openTurn(item.key)}
                    onInterrupt={
                      onAgentInterrupt ? (agentId) => live().onAgentInterrupt?.(agentId) : undefined
                    }
                    feedbackKind={
                      item.turn.finalMessage
                        ? feedbackByMessageId?.get(item.turn.finalMessage.messageId) ?? null
                        : null
                    }
                    onFeedback={
                      onFeedback ? (messageId, kind) => live().onFeedback?.(messageId, kind) : undefined
                    }
                    senderAvatarGlyph={
                      senderAvatarGlyphs?.get(item.turn.agentId) ?? null
                    }
                    senderAvatarUrl={senderAvatars?.get(item.turn.agentId) ?? null}
                    senderName={senderNames?.get(item.turn.agentId) ?? undefined}
                    showsSender={item.showsSender}
                    turn={item.turn}
                  />,
                );
              }
              const msg = item.message;
              if (msg.kind.trim().toLowerCase() === "permission_request") {
                return null;
              }
              const isOwn = ownActorId ? msg.senderActorId === ownActorId : false;
              const replyToMessage =
                msg.replyToMessageId && msg.replyToMessageId.length > 0
                  ? messageById.get(msg.replyToMessageId) ?? null
                  : null;
              const rowSource = sourceByKey.get(item.key);
              return wrapRow(
                item.key,
                <MemoMessageRow
                  isOwnMessage={isOwn}
                  onSelect={
                    !selection && rowSource && selectableMessage(rowSource)
                      ? () => live().startSelection(item.key)
                      : undefined
                  }
                  message={msg}
                  onDelete={onDeleteMessage ? (m) => live().onDeleteMessage?.(m) : undefined}
                  onEdit={
                    onEditMessage
                      ? (m) => live().onEditMessage?.(m.messageId, m.content)
                      : undefined
                  }
                  onJumpToReply={(targetId) => {
                    const index = live().feedItems.findIndex(
                      (entry) => entry.kind === "message" && entry.message.messageId === targetId,
                    );
                    if (index >= 0) live().scrollToIndex(index);
                  }}
                  onRetryOutbox={onRetryFailed ? (id) => live().onRetryFailed?.(id) : undefined}
                  feedbackKind={feedbackByMessageId?.get(msg.messageId) ?? null}
                  onFeedback={
                    onFeedback ? (kind) => live().onFeedback?.(msg.messageId, kind) : undefined
                  }
                  toolResult={(() => {
                    if (msg.kind.trim().toLowerCase() !== "agent_tool_call") return undefined;
                    const meta =
                      msg.metadata && typeof msg.metadata === "object"
                        ? (msg.metadata as Record<string, unknown>)
                        : {};
                    const toolId =
                      typeof meta.tool_id === "string" ? meta.tool_id : "";
                    return toolId ? resultByToolId.get(toolId) : undefined;
                  })()}
                  onReply={
                    onReplyToMessage
                      ? (m) => live().onReplyToMessage?.(m.messageId)
                      : undefined
                  }
                  outboxStatus={
                    isOwn
                      ? (outboxByMessageId.get(msg.messageId) as OutboxStatus | undefined)
                      : undefined
                  }
                  onGrantPermission={
                    onGrantPermission
                      ? (requestId, m) => live().onGrantPermission?.(requestId, m)
                      : undefined
                  }
                  onDenyPermission={
                    onDenyPermission
                      ? (requestId, m) => live().onDenyPermission?.(requestId, m)
                      : undefined
                  }
                  resolvedPermission={resolvedPermissionFor(msg, resolvedPermissionsByRequestId)}
                  replyToMessage={replyToMessage}
                  senderName={
                    !isOwn ? senderNames?.get(msg.senderActorId) ?? undefined : undefined
                  }
                  showsSender={item.showsSender}
                  senderAvatar={
                    isOwn
                      ? undefined
                      : {
                          actorId: msg.senderActorId,
                          glyph: senderAvatarGlyphs?.get(msg.senderActorId) ?? null,
                          url: senderAvatars?.get(msg.senderActorId) ?? null,
                        }
                  }
                />,
              );
            }}
          />
          </Reanimated.View>
        ) : !state.historySettled ? (
          // History still loading: breathing placeholders instead of a blank
          // screen that snaps full.
          <View style={styles.feedSkeleton} testID="session.feedSkeleton">
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow avatar={false} />
            <SkeletonRow />
          </View>
        ) : (
          <View style={styles.empty}>
            <Ionicons
              color={colors.slate}
              name="chatbubbles-outline"
              size={40}
            />
            <Text style={styles.emptyTitle}>{tHook("No messages yet")}</Text>
            <Text style={styles.emptyBody}>
              {tHook("Be the first to write in this session.")}
            </Text>
          </View>
        )}
        {searchOpen ? (
          <View style={styles.searchOverlay}>
            <SessionSearchBar
              currentIndex={searchIndex}
              matchCount={searchMatchCount}
              onChangeQuery={setSearchQuery}
              onDone={closeSearch}
              onNewer={() => {
                selectionTick();
                setSearchIndex((index) => Math.min(index + 1, searchMatchCount - 1));
              }}
              onOlder={() => {
                selectionTick();
                setSearchIndex((index) => Math.max(index - 1, 0));
              }}
              query={searchQuery}
            />
          </View>
        ) : null}
        {hasMessages && !isAtBottom ? (
          <Reanimated.View
            entering={ZoomIn.springify().damping(18)}
            exiting={ZoomOut.duration(140)}
            style={styles.jumpToBottomAnchor}
          >
          <PressableScale
            accessibilityLabel={
              newBelowCount > 0
                ? tHook("{{value}} new messages", { value: newBelowCount })
                : tHook("Jump to latest")
            }
            accessibilityRole="button"
            onPress={jumpToBottom}
            style={({ pressed }) => [styles.jumpToBottom, pressed ? styles.floatingPressed : null]}
            testID="session.jumpToBottom"
          >
            <Ionicons color={hai.onyx} name="chevron-down" size={18} />
            {newBelowCount > 0 ? (
              <View style={styles.jumpBadge}>
                <Text style={styles.jumpBadgeText}>{formatNewMessageCount(newBelowCount)}</Text>
              </View>
            ) : null}
          </PressableScale>
          </Reanimated.View>
        ) : null}
      </View>

      {replyTarget && !selection ? (
        <Reanimated.View
          entering={FadeInDown.duration(180)}
          exiting={FadeOutDown.duration(140)}
          style={styles.replyBar}
        >
          <View style={styles.replyBarAccent} />
          <View style={styles.replyBarBody}>
            <Text style={styles.replyBarLabel}>{tHook("Replying to message")}</Text>
            <Text numberOfLines={1} style={styles.replyBarPreview}>
              {replyTarget.content || tHook("(empty message)")}
            </Text>
          </View>
          {onClearReply ? (
            <PressableScale hitSlop={6} onPress={onClearReply} style={styles.replyBarClose}>
              <Ionicons color={colors.slate} name="close" size={16} />
            </PressableScale>
          ) : null}
        </Reanimated.View>
      ) : null}

      <AgentTurnDetailModal
        onClose={() => setSelectedTurnKey(null)}
        onDenyPermission={onDenyPermission}
        onGrantPermission={onGrantPermission}
        onInterrupt={onAgentInterrupt}
        planText={
          selectedTurn
            ? planSnapshots.find((snapshot) => snapshot.agentId === selectedTurn.agentId)
                ?.text ?? null
            : null
        }
        senderName={
          selectedTurn ? senderNames?.get(selectedTurn.agentId) ?? undefined : undefined
        }
        turn={selectedTurn}
      />

      {activeTodoText ? <TodoDock text={activeTodoText} /> : null}

      {(() => {
        const prefix = slashPrefix(composerText);
        if (prefix === null) return null;
        const candidates = filterSlashCommands(slashCommands ?? BUILT_IN_SLASH_COMMANDS, prefix);
        return (
          <SlashCommandsPopup
            candidates={candidates}
            onSelect={(command) => {
              selectionTick();
              onChangeComposerText(`/${command.name} `);
            }}
          />
        );
      })()}

      {(() => {
        if (!mentionPool || mentionPool.length === 0) return null;
        const query = mentionQuery(composerText);
        if (query === null) return null;
        const candidates = filterMentionCandidates(mentionPool, query);
        return (
          <MentionsPopup
            candidates={candidates}
            onSelect={(target) => {
              selectionTick();
              onChangeComposerText(applyMention(composerText, target));
            }}
          />
        );
      })()}

      {agentChips && agentChips.length > 0 ? (
        <AgentChipBar
          chips={agentChips}
          onInterrupt={onAgentInterrupt}
          onRemove={onAgentRemove}
          streamingAgentIds={streamingAgentIds}
        />
      ) : null}

      <KeyboardAvoidingView
        // Android too: under the edge-to-edge window SDK 57 enforces,
        // `adjustResize` no longer shrinks the window, so leaving Android to
        // the OS put the keyboard straight over the composer.
        behavior="padding"
        // The composer carries the bottom safe-area inset below (home
        // indicator / navigation bar). On iOS the keyboard's height already
        // covers that strip, so take it back out or the composer floats a
        // home-indicator's height above the keys. Edge-to-edge Android reports
        // the keyboard without the navigation bar, which the inset padding
        // makes up for exactly.
        // iOS: the view's frame is measured from below the root layout's
        // top safe-area padding, while the keyboard reports screen
        // coordinates — add that strip back or the composer's action row sits
        // behind the keys. It has to be the window's inset: the root
        // `SafeAreaView` consumes the top edge, so this screen's own context
        // reports 0 there.
        keyboardVerticalOffset={Platform.select({
          ios: windowTopInset + 8 - bottomInset,
          default: 0,
        })}
      >
        <View style={{ paddingBottom: bottomInset }}>
          {/* An unanswered question blocks the turn, so it takes the composer's
              place until it is answered or skipped — same swap iOS does. */}
          {selection ? (
            <MessageSelectionBar
              canDelete={selectionCanDelete}
              count={pickedMessages.length}
              onCancel={() => setSelection(null)}
              onCopy={() => {
                void Clipboard.setStringAsync(transcriptOf());
                successTone();
                showToast("success", tHook("Copied"));
                setSelection(null);
              }}
              onDelete={() => {
                onDeleteMessages?.(pickedMessages.map((m) => m.messageId));
                setSelection(null);
              }}
              onForward={() => {
                if (!onForwardText) return;
                const title = session.title.trim() || tHook("Untitled session");
                onForwardText(transcriptOf(tHook("Forwarded from “{{value}}”", { value: title })));
                setSelection(null);
              }}
            />
          ) : pendingQuestion && onAnswerQuestion && onSkipQuestion ? (
            <AcpQuestionCard
              errorMessage={questionErrorMessage}
              isSubmitting={isAnsweringQuestion}
              key={pendingQuestion.id}
              onSkip={() => onSkipQuestion(pendingQuestion)}
              onSubmit={(answers) => onAnswerQuestion(pendingQuestion, answers)}
              pending={pendingQuestion}
            />
          ) : (
            <SessionComposerShell
              composerText={composerText}
              connectionState={connectionState}
              isSending={isSending}
              onAttach={onAttach}
              onOpenAgents={onOpenMembers}
              onPasteImage={onPasteImage}
              selectedAgents={(agentChips ?? []).map((chip) => ({
                actorId: chip.agentId,
                displayName: chip.displayName,
                avatarUrl:
                  headerAvatars?.find((avatar) => avatar.actorId === chip.agentId)?.avatarUrl ?? null,
              }))}
              onChangeText={onChangeComposerText}
              onRemovePendingAttachment={(path) => {
                removePendingAttachment(state.session.teamId, state.session.sessionId, path);
              }}
              onSend={onSend}
              pendingAttachments={pendingAttachments}
              uploadingAttachments={uploadingAttachments}
              sendErrorMessage={sendErrorMessage}
            />
          )}
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

/**
 * The feed's rows, memoized. Every streamed chunk re-renders the screen; with
 * plain components that re-rendered every mounted row along with it. The
 * callbacks passed in read the current handlers through `latest`, which is
 * what lets the comparator ignore their identity.
 */
/** How long an opened feed keeps returning to its end while rows settle. */
const FEED_SETTLE_MS = 1500;
/**
 * How long a hidden feed waits for the network page before showing the
 * cache, when it opens on the first unread row. A fast page lands inside it.
 */
const UNREAD_PAGE_GRACE_MS = 300;
/**
 * How long the feed's height must hold still before it is shown. Measured on
 * a moto g35: FlashList keeps measuring rows above the end for up to ~0.8s
 * on a session of long replies, in bursts under ~130ms apart.
 */
const FEED_REVEAL_QUIET_MS = 150;

const MemoAgentTurnCard = memo(AgentTurnCard, propsEqualIgnoringFunctions);
const MemoMessageRow = memo(SessionMessageRow, propsEqualIgnoringFunctions);

const styles = StyleSheet.create({
  feedFade: {
    flex: 1,
  },
  feedSkeleton: {
    paddingTop: spacing.lg,
  },
  empty: {
    alignItems: "center",
    flex: 1,
    gap: spacing.md,
    justifyContent: "center",
    paddingHorizontal: spacing.xxl,
  },
  emptyBody: {
    color: colors.basalt,
    textAlign: "center",
    ...typography.secondaryBody,
  },
  emptyTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
  },
  errorBanner: {
    backgroundColor: "rgba(184,75,54,0.10)",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  errorBannerText: {
    color: colors.cinnabarDeep,
    ...typography.caption,
  },
  feed: {
    flex: 1,
  },
  floatingPressed: {
    opacity: 0.7,
  },
  searchOverlay: {
    left: 0,
    position: "absolute",
    right: 0,
    top: GLASS_HEADER_HEIGHT,
  },
  selectCircle: {
    alignItems: "center",
    borderColor: colors.slate,
    borderRadius: 11,
    borderWidth: 1.5,
    height: 22,
    justifyContent: "center",
    marginLeft: spacing.md,
    width: 22,
  },
  selectCircleOn: {
    backgroundColor: hai.cinnabar,
    borderColor: hai.cinnabar,
  },
  selectRow: {
    alignItems: "center",
    flexDirection: "row",
  },
  selectRowBody: {
    flex: 1,
  },
  highlightRow: {
    backgroundColor: colors.paper,
  },
  jumpBadge: {
    alignItems: "center",
    backgroundColor: hai.cinnabar,
    borderRadius: 9,
    height: 18,
    justifyContent: "center",
    minWidth: 18,
    paddingHorizontal: 4,
    position: "absolute",
    right: -4,
    top: -6,
  },
  jumpBadgeText: {
    color: colors.background,
    fontSize: 10,
    fontWeight: "600",
  },
  jumpToBottomAnchor: {
    bottom: spacing.md,
    position: "absolute",
    right: spacing.lg,
  },
  jumpToBottom: {
    alignItems: "center",
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    height: 36,
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { height: 1, width: 0 },
    shadowOpacity: 0.12,
    shadowRadius: 4,
    width: 36,
    elevation: 3,
  },
  feedContent: {
    paddingBottom: spacing.sm,
    // The header is pinned above the feed, so the first message needs room.
    paddingTop: GLASS_HEADER_HEIGHT + spacing.sm,
  },
  loadOlder: {
    alignItems: "center",
    paddingBottom: spacing.sm,
    paddingTop: spacing.xs,
  },
  loadOlderPressed: {
    opacity: 0.6,
  },
  loadOlderText: {
    color: colors.slate,
    ...typography.caption,
  },
  row: {
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    width: "100%",
  },
  rowOther: {
    alignItems: "flex-start",
  },
  turnAvatarSlot: {
    paddingLeft: spacing.lg,
    paddingTop: spacing.xs,
    width: spacing.lg + FEED_AVATAR_SIZE,
  },
  turnCaption: {
    color: colors.basalt,
    marginBottom: 2,
    paddingLeft: 4,
    ...iosType.caption,
  },
  turnCaptionModel: {
    color: colors.slate,
    ...iosType.caption2,
  },
  turnCard: {
    backgroundColor: colors.paper,
    borderColor: colors.hairline,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  turnCardActive: {
    borderColor: "rgba(184,75,54,0.24)",
  },
  turnCardLive: {
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  turnCardPressed: {
    opacity: 0.88,
  },
  /* Same far-side room as a person's bubble (iOS `FeedSenderGutter`). */
  turnColumn: {
    flex: 1,
    paddingLeft: 8,
    paddingRight: spacing.lg + 40,
    paddingVertical: spacing.xs,
  },
  turnDetailRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 4,
  },
  turnDetailText: {
    color: colors.slate,
    ...typography.caption,
  },
  turnFeedbackRow: {
    flexDirection: "row",
    gap: 14,
  },
  turnFooter: {
    alignItems: "center",
    flexDirection: "row",
    gap: 8,
  },
  turnFooterSpacer: {
    flex: 1,
  },
  turnLiveRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: 8,
    minHeight: 20,
  },
  typingDot: {
    backgroundColor: colors.slate,
    borderRadius: 999,
    height: 5,
    width: 5,
  },
  typingDots: {
    flexDirection: "row",
    gap: 3,
  },
  turnLiveElapsed: {
    color: colors.slate,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnLiveSnippet: {
    color: colors.slate,
    flexShrink: 1,
    ...typography.secondaryBody,
  },
  turnLiveStage: {
    color: colors.basalt,
    flexShrink: 0,
    ...typography.secondaryBody,
  },
  turnRow: {
    flexDirection: "row",
    width: "100%",
  },
  turnStopButton: {
    alignItems: "center",
    backgroundColor: "rgba(184,75,54,0.14)",
    borderRadius: 999,
    height: 20,
    justifyContent: "center",
    width: 20,
  },
  headerSeparator: {
    color: colors.slate,
    paddingHorizontal: 2,
    ...typography.caption,
  },
  headerAvatarImage: {
    height: "100%",
    width: "100%",
  },
  headerAvatarInitial: {
    color: hai.paper,
    fontSize: 10,
    fontWeight: "700",
  },
  headerAvatarTile: {
    alignItems: "center",
    backgroundColor: hai.basalt,
    borderColor: colors.mist,
    borderRadius: 999,
    borderWidth: 1.5,
    height: 22,
    justifyContent: "center",
    overflow: "hidden",
    width: 22,
  },
  headerAvatars: {
    alignItems: "center",
    flexDirection: "row",
    marginLeft: 4,
    marginRight: 8,
  },
  headerSlot: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    minWidth: 40,
  },
  replyBar: {
    alignItems: "center",
    backgroundColor: colors.paper,
    borderTopColor: colors.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: spacing.lg,
    paddingVertical: 8,
  },
  runtimeBar: {
    alignItems: "center",
    backgroundColor: hai.pebble,
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: spacing.lg,
    paddingVertical: 4,
  },
  runtimeBarPressed: {
    opacity: 0.7,
  },
  runtimeLabel: {
    color: colors.basalt,
    ...typography.monoMeta,
  },
  replyBarAccent: {
    backgroundColor: hai.cinnabar,
    borderRadius: 2,
    height: 28,
    width: 3,
  },
  replyBarBody: {
    flex: 1,
    gap: 1,
  },
  replyBarClose: {
    padding: 4,
  },
  replyBarLabel: {
    color: hai.cinnabar,
    ...typography.caption,
    fontWeight: "700",
  },
  replyBarPreview: {
    color: colors.basalt,
    ...typography.caption,
  },
  headerStatus: {
    alignItems: "center",
    flexDirection: "row",
    gap: 5,
    marginTop: 1,
  },
  headerStatusLabel: {
    color: colors.slate,
    ...typography.caption,
  },
  headerTitle: {
    color: colors.onyx,
    ...typography.cardTitle,
  },
  headerTitleBlock: {
    alignItems: "center",
    flex: 1,
    paddingHorizontal: spacing.xs,
  },
  screen: {
    backgroundColor: colors.mist,
    flex: 1,
  },
});
