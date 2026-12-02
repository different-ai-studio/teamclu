import { clearPendingPermissionsOnTurnIdle } from "@/lib/teamclu/handle-session-event-permission-resolved";
import { sessionFlowLog } from "@/lib/session/session-flow-log";
import { attachmentKey, useRuntimeStateStore } from "@/stores/runtime-state-store";
import { useSessionStore } from "@/stores/session-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";

/** Whether the actor's retained snapshot still lists an attachment for the session. */
export function isSessionAttached(actorId: string, sessionId: string): boolean {
  const aid = actorId.trim();
  const sid = sessionId.trim();
  if (!aid || !sid) return false;
  return attachmentKey(aid, sid) in useRuntimeStateStore.getState().byRuntimeId;
}

/**
 * The daemon no longer holds the agent's attachment to this session, so the
 * turn it was running is gone: nothing will answer a question, an approval or
 * a cancel, and no Active→Idle will arrive to close the dock. Drop what this
 * client still shows for that turn.
 *
 * Callers must already know the attachment is gone — from the daemon's own
 * "no attachment" answer agreeing with the retain, or from the retain dropping
 * the session. Closing the dock on a guess makes a running reply vanish.
 */
export function releaseDetachedTurn(sessionId: string, actorId: string, reason: string): void {
  const sid = sessionId.trim();
  const aid = actorId.trim();
  if (!sid || !aid) return;
  const streaming = useV2StreamingStore.getState();
  streaming.closeLiveDock(sid, aid, { reason });
  streaming.clearInterruptedFlushPending(sid, aid);
  clearPendingPermissionsOnTurnIdle(sid, aid);
  useSessionStore.getState().dropQuestionsForAgent(sid, aid);
  sessionFlowLog("attachment.detached.release", { sessionId: sid, actorId: aid, reason });
}
