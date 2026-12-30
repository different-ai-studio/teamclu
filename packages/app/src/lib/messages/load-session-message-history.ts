import { isChromeExtension } from "@/lib/config/platform";
import { isTauri } from "@/lib/utils";
import { getBackend } from "@/lib/backend";
import type { MessageRow } from "@/lib/cache/local-cache";
import { historyRowsToMessageRows } from "@/lib/messages/message-history-map";
import { messageRowsToProto } from "@/lib/session-export/collect";
import { syncMessagesForSession } from "@/lib/sync/message-sync";
import { logExtMsgDiag, summarizeProtosForExtDiag } from "@/lib/diagnostics/extension-msg-diag";
import { create as createMessage } from "@bufbuild/protobuf";
import { MessageSchema, MessageKind, type Message } from "@/lib/proto/teamclu_pb";
import { usePendingAttachmentUploadStore } from "@/stores/pending-attachment-upload-store";
import { useSessionMessageStore } from "@/stores/session-message-store";

const kindMap: Record<string, MessageKind> = {
  text: MessageKind.TEXT,
  system: MessageKind.SYSTEM,
  agent_thinking: MessageKind.AGENT_THINKING,
  agent_tool_call: MessageKind.AGENT_TOOL_CALL,
  agent_tool_result: MessageKind.AGENT_TOOL_RESULT,
  agent_reply: MessageKind.AGENT_REPLY,
};

type LoadSessionMessageHistoryOptions = {
  sessionId: string;
  teamId: string;
  workspacePath?: string | null;
  forceFull?: boolean;
  signal?: AbortSignal;
};

function parseTimestamp(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.NaN : ms;
}

/**
 * Keep only the pulled rows the local cache does not already hold at this
 * `updatedAt` or newer. A full history pull used to be written back row by
 * row regardless, so reopening a 500-message session paid 500 upserts to
 * change nothing; the cache's own upsert already ignores stale rows, this
 * just stops handing it the ones it would ignore.
 *
 * Compared as instants, not strings: rows written by the live MQTT path and
 * rows mapped from the Cloud API can format the same moment differently.
 * Anything unparseable is treated as changed — the upsert is the safe side.
 */
export function selectRowsNewerThanLocal(
  pulled: MessageRow[],
  local: readonly MessageRow[],
): MessageRow[] {
  if (local.length === 0) return pulled;
  const localUpdatedAt = new Map(local.map((row) => [row.id, row.updatedAt]));
  return pulled.filter((row) => {
    const seen = localUpdatedAt.get(row.id);
    if (seen === undefined) return true;
    const pulledMs = parseTimestamp(row.updatedAt);
    const seenMs = parseTimestamp(seen);
    if (Number.isNaN(pulledMs) || Number.isNaN(seenMs)) return true;
    return pulledMs > seenMs;
  });
}

function partsJsonOf(message: Message): string {
  return (message as unknown as { partsJson?: string | null }).partsJson ?? "";
}

/** Same fields `messageRowsToProto` sets, parts included. */
export function sameMessageList(
  current: readonly Message[] | undefined,
  next: readonly Message[],
): boolean {
  if (!current || current.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const a = current[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.messageId !== b.messageId ||
      a.kind !== b.kind ||
      a.content !== b.content ||
      a.metadataJson !== b.metadataJson ||
      a.senderActorId !== b.senderActorId ||
      a.turnId !== b.turnId ||
      a.replyToMessageId !== b.replyToMessageId ||
      a.model !== b.model ||
      a.createdAt !== b.createdAt ||
      partsJsonOf(a) !== partsJsonOf(b)
    ) {
      return false;
    }
  }
  return true;
}

/** Preserve optimistic messages whose attachments are still uploading so a
 * concurrent history refresh or session switch-back cannot wipe the bubble. */
function withPendingUploadMessages(sessionId: string, next: Message[]): Message[] {
  const pendingEntries = Object.values(
    usePendingAttachmentUploadStore.getState().byMessageId,
  ).filter((entry) => entry.sessionId === sessionId);
  if (pendingEntries.length === 0) return next;
  const existingIds = new Set(next.map((m) => m.messageId));
  const missing = pendingEntries
    .filter((entry) => !existingIds.has(entry.messageId))
    .map((entry) => entry.optimisticMessage);
  if (missing.length === 0) return next;
  return [...next, ...missing];
}

// An identical replacement re-runs the adapter and re-renders the whole thread.
function setMessagesIfChanged(sessionId: string, next: Message[]): void {
  const merged = withPendingUploadMessages(sessionId, next);
  const store = useSessionMessageStore.getState();
  if (sameMessageList(store.messages[sessionId], merged)) return;
  store.setMessages(sessionId, merged);
}

/** Hydrate session-message store from local cache + cloud (same paths as main session). */
export async function loadSessionMessageHistory(
  options: LoadSessionMessageHistoryOptions,
): Promise<void> {
  const { sessionId, teamId, workspacePath, forceFull = false, signal } = options;
  if (!sessionId || signal?.aborted) return;

  if (isTauri()) {
    const { loadMessagesForSession } = await import("@/lib/cache/local-cache");
    const localMsgs = await loadMessagesForSession(
      sessionId,
      false,
      workspacePath ?? undefined,
    );
    if (signal?.aborted) return;
    if (localMsgs.length > 0) {
      setMessagesIfChanged(sessionId, messageRowsToProto(localMsgs));
    }

    const synced = await syncMessagesForSession(sessionId, teamId, { full: forceFull });
    if (forceFull && teamId) {
      const { syncParticipantsForSession } = await import(
        "@/lib/sync/session-participant-sync"
      );
      await syncParticipantsForSession(sessionId, teamId);
    }
    if (signal?.aborted) return;
    if (synced > 0) {
      const fresh = await loadMessagesForSession(
        sessionId,
        false,
        workspacePath ?? undefined,
      );
      if (!signal?.aborted) {
        setMessagesIfChanged(sessionId, messageRowsToProto(fresh));
      }
    }
    return;
  }

  if (isChromeExtension()) {
    const { loadMessagesForSession, upsertMessagesBatch } = await import("@/lib/cache/local-cache");
    const localMsgs = await loadMessagesForSession(sessionId, false);
    if (signal?.aborted) return;
    if (localMsgs.length > 0) {
      const localProtos = withPendingUploadMessages(
        sessionId,
        messageRowsToProto(localMsgs),
      );
      useSessionMessageStore.getState().setMessages(sessionId, localProtos);
      logExtMsgDiag("history.ext.hydrateLocal", {
        sessionId,
        ...summarizeProtosForExtDiag(localProtos),
      });
    }

    let historyRows;
    try {
      historyRows = (await getBackend().messages.listMessages(sessionId)).rows;
    } catch (error) {
      console.warn(
        "[history] load failed:",
        error instanceof Error ? error.message : error,
      );
      if (!signal?.aborted && localMsgs.length === 0) {
        useSessionMessageStore
          .getState()
          .setMessages(sessionId, withPendingUploadMessages(sessionId, []));
      }
      return;
    }
    if (signal?.aborted) return;

    const memoryBeforeCloud = useSessionMessageStore.getState().messages[sessionId] ?? [];
    const changedRows = selectRowsNewerThanLocal(
      historyRowsToMessageRows(historyRows, {
        teamId,
        origin: getBackend().kind,
      }),
      localMsgs,
    );
    logExtMsgDiag("history.ext.beforeCloudUpsert", {
      sessionId,
      cloudCount: historyRows.length,
      changedCount: changedRows.length,
      memory: summarizeProtosForExtDiag(memoryBeforeCloud),
    });
    if (changedRows.length > 0) {
      await upsertMessagesBatch(changedRows);
    } else if (localMsgs.length > 0) {
      // Nothing new and the store already shows the cached rows: the reload
      // below would only replace them with themselves.
      return;
    }
    if (signal?.aborted) return;

    const fresh = await loadMessagesForSession(sessionId, false);
    if (!signal?.aborted) {
      const freshProtos = withPendingUploadMessages(
        sessionId,
        messageRowsToProto(fresh),
      );
      useSessionMessageStore.getState().setMessages(sessionId, freshProtos);
      logExtMsgDiag("history.ext.afterSetMessages", {
        sessionId,
        note: "whole-replace from cache after cloud upsert — check partsLen / interruptCount",
        ...summarizeProtosForExtDiag(freshProtos),
      });
    }
    return;
  }

  let historyRows;
  try {
    historyRows = (await getBackend().messages.listMessages(sessionId)).rows;
  } catch (error) {
    console.warn("[history] load failed:", error instanceof Error ? error.message : error);
    if (!signal?.aborted) {
      useSessionMessageStore
        .getState()
        .setMessages(sessionId, withPendingUploadMessages(sessionId, []));
    }
    return;
  }
  if (signal?.aborted) return;

  const backendMsgs = historyRows.map((r) => {
    const metadataJson =
      r.metadata == null
        ? ""
        : typeof r.metadata === "string"
          ? r.metadata
          : JSON.stringify(r.metadata);
    return createMessage(MessageSchema, {
      messageId: r.id,
      sessionId: r.session_id,
      senderActorId: r.sender_actor_id ?? "",
      kind: kindMap[r.kind] ?? MessageKind.TEXT,
      content: r.content ?? "",
      model: r.model ?? "",
      turnId: r.turn_id ?? "",
      replyToMessageId: r.reply_to_message_id ?? "",
      metadataJson,
      createdAt: BigInt(Math.floor(new Date(r.created_at).getTime() / 1000)),
    });
  });
  useSessionMessageStore
    .getState()
    .setMessages(sessionId, withPendingUploadMessages(sessionId, backendMsgs));
}
