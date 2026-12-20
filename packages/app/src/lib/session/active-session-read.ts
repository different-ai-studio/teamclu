import { MessageKind } from "@/lib/proto/teamclu_pb";
import { useSessionListStore } from "@/stores/session-list-store";
import { useSessionSelectionStore } from "@/stores/session-selection-store";

/** Match inbox list refresh debounce — coalesce burst mark-read calls. */
const MARK_ACTIVE_SESSION_READ_MS = 300;

/** True when the user is actively viewing this session (not archived overlay). */
export function isSessionActivelyViewed(sessionId: string): boolean {
  const { activeSessionId, viewingArchivedSessionId } =
    useSessionSelectionStore.getState();
  return (
    activeSessionId === sessionId && viewingArchivedSessionId !== sessionId
  );
}

export function shouldMarkSessionUnread(sessionId: string): boolean {
  return !isSessionActivelyViewed(sessionId);
}

/**
 * Live AGENT_REPLY ids are published on MQTT before Cloud persist. Pinning
 * that id on mark-viewed trips the last_read_message_id FK. Unread uses
 * last_read_at, so omit the pin until a persisted id is known.
 */
export function lastReadMessageIdForLiveMessage(
  kind: MessageKind,
  messageId: string | null | undefined,
): string | null {
  if (kind === MessageKind.AGENT_REPLY) return null;
  return messageId && messageId !== "" ? messageId : null;
}

interface PendingRead {
  timer: ReturnType<typeof setTimeout>;
  /** Captured at schedule time — mark-read still runs if user switches away mid-debounce. */
  scheduledWhileActive: boolean;
  lastReadMessageId: string | null;
}

const pendingBySession = new Map<string, PendingRead>();

/**
 * Debounced mark-read for messages arriving while the session is open.
 * Attention clears only after `markSessionViewed` succeeds (same path as
 * opening a session), so a failed write does not leave a false "read" state.
 * The active row already hides unread/mention chips via `!isActive`.
 */
export function scheduleMarkActiveSessionRead(
  sessionId: string,
  lastReadMessageId?: string | null,
  opts?: { afterMarkRead?: () => void },
): void {
  const scheduledWhileActive = isSessionActivelyViewed(sessionId);
  if (!scheduledWhileActive) return;

  const existing = pendingBySession.get(sessionId);
  if (existing) clearTimeout(existing.timer);

  const lastReadMessageIdNorm =
    lastReadMessageId != null && lastReadMessageId !== ""
      ? lastReadMessageId
      : (existing?.lastReadMessageId ?? null);

  pendingBySession.set(sessionId, {
    scheduledWhileActive: true,
    lastReadMessageId: lastReadMessageIdNorm,
    timer: setTimeout(() => {
      pendingBySession.delete(sessionId);
      void useSessionListStore
        .getState()
        .markSessionViewed(sessionId, lastReadMessageIdNorm)
        .then(() => {
          opts?.afterMarkRead?.();
        });
    }, MARK_ACTIVE_SESSION_READ_MS),
  });
}

/** Test hook — clears pending debounced mark-read timers. */
export function resetActiveSessionReadForTests(): void {
  for (const entry of pendingBySession.values()) {
    clearTimeout(entry.timer);
  }
  pendingBySession.clear();
}
