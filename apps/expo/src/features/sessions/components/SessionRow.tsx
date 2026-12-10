import { memo } from "react";
import { Ionicons } from "@expo/vector-icons";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { formatRelativeTime } from "../../../lib/relative-time";
import { colors, hai, iosType, spacing } from "../../../ui/theme";
import { t } from "../../../lib/i18n";
import { mentionPlainText } from "../mention-display";
import type { SessionLiveActivity } from "../live-activity";
import type { SessionContext } from "../session-context-names";
import type { SessionSummary } from "../session-types";
import {
  SESSION_AVATAR_SIZE,
  SessionAvatar,
  sessionAvatarFaces,
  unreadMarker,
  type SessionAvatarActor,
} from "./SessionAvatar";

/**
 * One row of the sessions list, laid out after Telegram's chat list and
 * ported from the iOS `AgentRowView` (`SessionListHelpers.swift`): avatar on
 * the left carrying the unread count and the live-activity dot, title and
 * time on the first line, then the app/idea context and the preview, with an
 * "Open" button on the right when the session belongs to an app.
 */

/** Runtime status raw values (`AgentAttachment.status`). */
const STATUS_STOPPED = 5;

export type SessionRowRuntime = {
  /** `AgentAttachment.status`; 0/undefined means no attachment — a cold session. */
  status?: number;
  agentType?: number;
  statusLabel?: string;
};

type SessionRowProps = {
  /** Team directory, for the avatar's names, kinds and pictures. */
  actorsById?: ReadonlyMap<string, SessionAvatarActor>;
  /** Left out of the avatar: the row shows the other side. */
  currentActorId?: string | null;
  isActive?: boolean;
  isMuted?: boolean;
  isPinned?: boolean;
  /**
   * From the session's live stream (iOS #1567): an agent is working here, or
   * is waiting on you. Drawn as a dot on the avatar's corner while lit.
   */
  activity?: SessionLiveActivity;
  /** Live runtime attachment for this session's agent, when known. */
  runtime?: SessionRowRuntime | null;
  session: SessionSummary;
  /** The idea this session belongs to (iOS #1597); an app's is not drawn. */
  context?: SessionContext | null;
  /** Unsent composer text: shown as "Draft: …" in place of the last message. */
  draft?: string | null;
  onLongPress?: (session: SessionSummary) => void;
  onPress?: (session: SessionSummary) => void;
  /** Opens the session's app. Absent hides the button. */
  onOpenApp?: (appId: string) => void;
  /** Overrides the server's `unreadCount` (e.g. a local unread store). */
  unreadCount?: number;
};

const AVATAR_GAP = 12;
const CONTEXT_COLOR = "rgba(34,32,29,0.75)";
/** Where the text column starts; the list's divider lines up with it. */
export const SESSION_ROW_TEXT_INDENT = spacing.lg + SESSION_AVATAR_SIZE + AVATAR_GAP;

export function SessionRow({
  actorsById,
  currentActorId = null,
  isActive = false,
  isMuted = false,
  isPinned = false,
  activity = "quiet",
  runtime,
  session,
  context: contextProp = null,
  draft = null,
  onLongPress,
  onPress,
  onOpenApp,
  unreadCount,
}: SessionRowProps) {
  const title = session.title.trim() || "Untitled session";
  const lastMessage = mentionPlainText(session.lastMessagePreview).trim();
  const draftPreview = draft ? mentionPlainText(draft).replace(/\s+/g, " ").trim() : "";
  const timeLabel = formatRelativeTime(session.lastMessageAt || session.createdAt);
  const count = unreadCount ?? session.unreadCount ?? 0;
  const isStopped = runtime?.status === STATUS_STOPPED;
  const faces = sessionAvatarFaces({
    primaryAgentId: session.primaryAgentId,
    createdBy: session.createdBy,
    participantActorIds: session.participantActorIds,
    currentActorId,
    actorsById,
  });
  const isGroup =
    session.participantCount > 2 || faces.filter((face) => !face.isCurrentUser).length > 1;
  const appId = session.appId ?? "";
  // The app's name is not shown: the "Open" button already says the session
  // belongs to an app, and the title usually names it anyway.
  const context = contextProp?.kind === "app" ? null : contextProp;
  // Two preview lines, or one under the context line, so no row grows past
  // three lines of text.
  const previewLines = context ? 1 : 2;

  return (
    <Pressable
      accessibilityRole={onPress ? "button" : undefined}
      delayLongPress={350}
      disabled={!onPress}
      onLongPress={onLongPress ? () => onLongPress(session) : undefined}
      onPress={() => onPress?.(session)}
      style={({ pressed }) => [
        styles.row,
        isActive ? styles.activeRow : null,
        pressed && onPress ? styles.pressed : null,
      ]}
    >
      <SessionAvatar
        activity={activity}
        faces={faces}
        isGroup={isGroup}
        unread={unreadMarker(Boolean(session.hasUnread) || count > 0, count)}
      />

      <View style={styles.textColumn}>
        <View style={styles.titleLine}>
          <Text
            numberOfLines={1}
            style={[styles.title, isStopped ? styles.titleStopped : null]}
          >
            {title}
          </Text>
          {/* Quiet markers — bare Slate glyphs, no capsule, per the Hai
              restraint rule that status whispers rather than shouts. */}
          {isPinned ? <Ionicons color={colors.slate} name="pin" size={11} /> : null}
          {isMuted ? (
            <Ionicons
              accessibilityLabel={t("Muted")}
              color={colors.slate}
              name="notifications-off"
              size={11}
            />
          ) : null}
          <View style={styles.titleSpacer} />
          <Text style={styles.time}>{timeLabel}</Text>
        </View>

        <View style={styles.bodyLine}>
          <View style={styles.bodyText}>
            {context ? (
              <View style={styles.context}>
                <Ionicons
                  color={CONTEXT_COLOR}
                  name="bulb-outline"
                  size={11}
                />
                <Text numberOfLines={1} style={styles.contextName}>
                  {context.name}
                </Text>
              </View>
            ) : null}
            {draftPreview ? (
              <Text numberOfLines={previewLines} style={styles.summary}>
                <Text style={styles.draftLabel}>{t("Draft:")}</Text>
                {draftPreview}
              </Text>
            ) : lastMessage ? (
              <Text numberOfLines={previewLines} style={styles.summary}>
                {lastMessage}
              </Text>
            ) : null}
          </View>

          {appId && onOpenApp ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={6}
              onPress={() => onOpenApp(appId)}
              style={({ pressed }) => [styles.openButton, pressed ? styles.openPressed : null]}
              testID="sessions.row.openApp"
            >
              <Text style={styles.openText}>{t("Open session app")}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  activeRow: {
    backgroundColor: colors.paper,
  },
  bodyLine: {
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
  },
  bodyText: {
    flex: 1,
    gap: 2,
  },
  context: {
    alignItems: "center",
    flexDirection: "row",
    gap: 4,
  },
  contextName: {
    color: CONTEXT_COLOR,
    flexShrink: 1,
    ...iosType.subheadline,
  },
  draftLabel: {
    color: hai.cinnabar,
  },
  openButton: {
    backgroundColor: hai.cinnabar,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  openPressed: {
    opacity: 0.75,
  },
  openText: {
    color: "#FFFFFF",
    ...iosType.subheadline,
    fontWeight: "600",
  },
  pressed: {
    backgroundColor: "rgba(34,32,29,0.07)",
  },
  row: {
    alignItems: "center",
    backgroundColor: "transparent",
    flexDirection: "row",
    gap: AVATAR_GAP,
    paddingHorizontal: spacing.lg,
    // iOS gets ~8pt more per side from SwiftUI List's own row padding on top
    // of the same insets; 18 lands both at ~103pt for a two-line row.
    paddingVertical: 18,
  },
  summary: {
    color: colors.slate,
    ...iosType.subheadline,
  },
  textColumn: {
    alignSelf: "stretch",
    flex: 1,
    gap: 4,
    minHeight: SESSION_AVATAR_SIZE,
  },
  time: {
    color: colors.slate,
    ...iosType.caption,
  },
  title: {
    color: colors.onyx,
    flexShrink: 1,
    ...iosType.body,
    fontWeight: "600",
  },
  titleLine: {
    alignItems: "center",
    flexDirection: "row",
    gap: 4,
  },
  titleSpacer: {
    flex: 1,
    minWidth: 6,
  },
  titleStopped: {
    color: colors.basalt,
  },
});

/**
 * Props whose change should redraw a row. Callbacks are left out: the list
 * passes ones that stay current through a ref (SessionsListScreen), and
 * comparing them would re-render every row on every list render. A
 * runtime and a context are compared by what the row shows of them.
 */
export function sessionRowPropsEqual(prev: SessionRowProps, next: SessionRowProps): boolean {
  return (
    prev.session === next.session &&
    prev.actorsById === next.actorsById &&
    prev.currentActorId === next.currentActorId &&
    prev.isActive === next.isActive &&
    prev.isMuted === next.isMuted &&
    prev.isPinned === next.isPinned &&
    prev.activity === next.activity &&
    prev.draft === next.draft &&
    prev.unreadCount === next.unreadCount &&
    (prev.runtime?.status ?? null) === (next.runtime?.status ?? null) &&
    (prev.context?.kind ?? null) === (next.context?.kind ?? null) &&
    (prev.context?.name ?? null) === (next.context?.name ?? null) &&
    Boolean(prev.onPress) === Boolean(next.onPress) &&
    Boolean(prev.onLongPress) === Boolean(next.onLongPress) &&
    Boolean(prev.onOpenApp) === Boolean(next.onOpenApp)
  );
}

/** `SessionRow` that skips redraws when nothing it shows has changed. */
export const SessionRowMemo = memo(SessionRow, sessionRowPropsEqual);

