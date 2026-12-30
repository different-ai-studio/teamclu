// Outbox sender — ports iOS `OutboxSender` to the Tauri/web client.
//
// Loop: every TICK_MS, fetch due rows (state=pending && nextAttemptAt <= now)
// from `useOutboxStore`, run `attempt()` on each. On success → state=delivered
// (UI shows check, row is GC'd after the next tick). On failure → bump
// attempt_count, schedule next nextAttemptAt with exponential backoff
// (`outboxBackoffMs`), or transition to `failed` once `OUTBOX_MAX_ATTEMPTS`
// hit (user can click the bubble's error dot to call `useOutboxStore.retry`).
//
// The sender is a singleton — `startOutboxSender()` is idempotent and should
// be called once on app boot after the outbox store is hydrated.

import { isAgentActorType } from "@/lib/actor/actor-type";
import { BackendError, getBackend } from "@/lib/backend";
import { ensureAgentRuntimesForSession } from "@/lib/teamclu/ensure-agent-runtime";
import { resolveSessionWorkspaceHintForRuntimeStart } from "@/lib/teamclu/resolve-runtime-start-workspace";
import {
  OUTBOX_MAX_ATTEMPTS,
  outboxBackoffMs,
  useOutboxStore,
  type OutboxEntry,
} from "@/stores/outbox-store";
import {
  sessionFlowError,
  sessionFlowLog,
  summarizeText,
} from "@/lib/session/session-flow-log";
import { mentionPermissionMetadata } from "@/lib/session/session-permission-mode-wire";
import { knowledgeRequestMetadata } from "@/lib/knowledge/knowledge-request";
import { bumpSessionListLastMessage } from "@/lib/session/session-list-preview";
import { maybeAutoTitleSessionFromFirstMessage } from "@/lib/session/session-auto-title";
import { useSessionListStore } from "@/stores/session-list-store";
import {
  describeSendRejection,
  permanentSendRejection,
  type SendRejection,
} from "@/lib/messages/send-rejection";
import { composerDraftKey, useComposerDraftStore } from "@/stores/composer-draft-store";
import { takeSentDraft, useAgentNotPermittedStore } from "@/stores/agent-not-permitted-store";
import i18n from "@/lib/i18n";

const TICK_MS = 1000;
const DELIVERED_GC_MS = 5000;

let started = false;
let timer: ReturnType<typeof setInterval> | null = null;
let inflightTick = false;

function buildOutgoingMetadata(entry: OutboxEntry): Record<string, unknown> {
  const displayMentionActorIds = entry.displayMentionActorIds ?? [];
  return {
    mention_actor_ids: entry.mentionActorIds,
    ...mentionPermissionMetadata(entry.sessionId, entry.mentionActorIds),
    ...knowledgeRequestMetadata(entry.content),
    ...(displayMentionActorIds.length > 0
      ? { display_mention_actor_ids: displayMentionActorIds }
      : {}),
    ...(entry.attachmentUrls.length > 0
      ? { attachment_urls: entry.attachmentUrls }
      : {}),
    ...(entry.attachments && entry.attachments.length > 0
      ? { attachments: entry.attachments }
      : {}),
  };
}

async function resolveLocalDaemonActorIdIfTauri(): Promise<string | null> {
  const { isTauri } = await import("@/lib/utils");
  if (!isTauri()) return null;
  try {
    const { getLocalDaemonActorId } = await import("@/lib/daemon/daemon-agent-admin");
    return await getLocalDaemonActorId();
  } catch {
    return null;
  }
}

async function insertOutgoingCloud(
  entry: OutboxEntry,
  metadata: Record<string, unknown>,
): Promise<{ duplicateAlreadyInserted: boolean }> {
  sessionFlowLog("outbox_sender.message_insert.begin", {
    messageId: entry.messageId,
    sessionId: entry.sessionId,
    teamId: entry.teamId,
  });
  let duplicateAlreadyInserted = false;
  try {
    await getBackend().messages.insertOutgoingMessage({
      id: entry.messageId,
      teamId: entry.teamId,
      sessionId: entry.sessionId,
      senderActorId: entry.senderActorId,
      kind: "text",
      content: entry.content,
      model: entry.model ?? null,
      metadata,
      createdAt: entry.createdAt,
    });
  } catch (error) {
    // Conflict on `id` means this same message already landed on a prior
    // attempt (the network round-trip dropped before we got the ACK).
    if (error instanceof BackendError && error.category === "Conflict") {
      duplicateAlreadyInserted = true;
    } else {
      throw error;
    }
  }
  sessionFlowLog("outbox_sender.message_insert.ok", {
    messageId: entry.messageId,
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    duplicateAlreadyInserted,
  });
  return { duplicateAlreadyInserted };
}

function afterCloudPersist(entry: OutboxEntry): void {
  bumpSessionListLastMessage(entry.sessionId, entry.content, {
    at: entry.createdAt,
    markUnread: false,
  });
  void useSessionListStore
    .getState()
    .markSessionViewed(entry.sessionId, entry.messageId);
  // Quick-empty / solo-agent shells start as "Name (HH:mm)". Once the first
  // user message is persisted, rename from its summary so the session list
  // is distinguishable. No-op once the title is no longer a placeholder.
  void maybeAutoTitleSessionFromFirstMessage(entry.sessionId, entry.content).catch(
    (err) => {
      console.warn("[outbox] auto-title failed (non-fatal):", err);
    },
  );
  useOutboxStore.getState().markCloudPersisted(entry.messageId);
}

type PreparedRuntimeEnsure = {
  agentActorIds: string[];
  workspaceIdHint: string;
};

/**
 * Prefetch participant roster + daemon actor id + workspace hint in parallel
 * with the Cloud message insert so `ensureAgentRuntimesForSession` can fire
 * immediately once the row is persisted instead of paying 2-3 serial cloud
 * round-trips after insert.
 */
async function prepareRuntimeEnsure(
  entry: OutboxEntry,
): Promise<PreparedRuntimeEnsure | null> {
  if (entry.mentionActorIds.length === 0) return null;
  const sessionMembers = getBackend().sessionMembers;
  const localDaemonPromise = resolveLocalDaemonActorIdIfTauri();
  let participants = await sessionMembers.listParticipants(entry.sessionId);
  // The shared roster read can predate someone who just joined; never drop a mention on it.
  if (!entry.mentionActorIds.every((id) => participants.some((p) => p.id === id))) {
    participants = await sessionMembers.listParticipants(entry.sessionId, { fresh: true });
  }
  const agentActorIds = entry.mentionActorIds.filter((id) => {
    const row = participants.find((p) => p.id === id);
    return row ? isAgentActorType(row.actor_type) : false;
  });
  if (agentActorIds.length === 0) return null;
  const localDaemonActorId = await localDaemonPromise;
  const workspaceIdHint =
    entry.workspaceIdHint?.trim() ||
    (await resolveSessionWorkspaceHintForRuntimeStart({
      teamId: entry.teamId,
      sessionId: entry.sessionId,
      agentActorIds,
      localDaemonActorId,
    }));
  return { agentActorIds, workspaceIdHint };
}

function kickRemoteRuntimeEnsure(
  entry: OutboxEntry,
  prepPromise: Promise<PreparedRuntimeEnsure | null>,
): void {
  if (entry.mentionActorIds.length === 0) return;
  void (async () => {
    const prepared = await prepPromise;
    if (!prepared || prepared.agentActorIds.length === 0) return;
    const { agentActorIds, workspaceIdHint } = prepared;
    sessionFlowLog("outbox_sender.runtime_ensure.begin", {
      messageId: entry.messageId,
      sessionId: entry.sessionId,
      teamId: entry.teamId,
      agentActorIds,
      workspaceIdHint: workspaceIdHint || null,
    });
    await ensureAgentRuntimesForSession({
      sessionId: entry.sessionId,
      teamId: entry.teamId,
      agentActorIds,
      modelId: entry.model ?? undefined,
      workspaceIdHint: workspaceIdHint || undefined,
      reason: "outbox_send",
    });
  })().catch((err) => {
    sessionFlowError("outbox_sender.runtime_ensure.failed", err, {
      messageId: entry.messageId,
      sessionId: entry.sessionId,
      teamId: entry.teamId,
    });
  });
}

/** Cloud insert (FC fans out) → best-effort runtime ensure. */
async function attemptSend(
  entry: OutboxEntry,
  metadata: Record<string, unknown>,
): Promise<void> {
  const store = useOutboxStore.getState();

  // Start resolving participants + workspace hint in parallel with the Cloud
  // insert; runtimeStart itself still runs strictly AFTER insert succeeds so
  // daemon catchup always sees the persisted row.
  const runtimePrepPromise =
    entry.mentionActorIds.length > 0
      ? prepareRuntimeEnsure(entry)
      : Promise.resolve(null);

  try {
    // Persist first so daemon catchup (triggered by runtimeStart below) can
    // see @-mentioned rows. Previously runtimeStart ran before insert, so
    // dedup catchup always replayed an empty slice for the outbound message.
    await insertOutgoingCloud(entry, metadata);
  } catch (error) {
    // Avoid unhandled rejection from the speculatively-started prep promise.
    void runtimePrepPromise.catch(() => {});
    throw error;
  }
  afterCloudPersist(entry);

  // No client publish on session/live: the member MQTT ACL does not allow it
  // (EMQX acknowledges and drops a denied publish). The insert above is the
  // delivery — FC publishes the row on session/live for the other members and
  // on each mentioned agent's inbox, which is what wakes an online daemon.

  // Belt-and-suspenders cold-start: ensure the mentioned agent's runtime is up.
  // Best-effort and NON-BLOCKING on purpose.
  kickRemoteRuntimeEnsure(entry, runtimePrepPromise);

  await store.updateState(entry.messageId, {
    state: "delivered",
    lastError: null,
  });
  sessionFlowLog("outbox_sender.attempt.delivered", {
    messageId: entry.messageId,
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    path: "remote",
  });
}

/**
 * Nothing was written, so the typed text goes back to the composer — unless the
 * user has started on something else there since — and the reason sits above
 * it. A replay after a restart has no typed text to give back; its bubble still
 * shows the failure.
 */
function keepRefusedDraft(entry: OutboxEntry, refusal: NonNullable<SendRejection["agentNotPermitted"]>): void {
  const typed = takeSentDraft(entry.messageId);
  const key = composerDraftKey(entry.sessionId);
  const drafts = useComposerDraftStore.getState();
  if (typed && !drafts.text(key).trim()) drafts.setText(key, typed);
  useAgentNotPermittedStore.getState().show(entry.sessionId, {
    messageId: entry.messageId,
    agentIds: refusal.agentIds,
    agentNames: refusal.agentNames,
  });
}

/** Say it once, where the user is looking. Never fails a send attempt. */
async function notifySendRejected(reason: string): Promise<void> {
  try {
    const { toast } = await import("sonner");
    toast.error(i18n.t("chat.sendStatus.rejectedTitle", "消息没有发出去"), {
      description: reason,
    });
  } catch (err) {
    console.warn("[outbox] could not surface the rejection toast:", err);
  }
}

async function attempt(entry: OutboxEntry): Promise<void> {
  const store = useOutboxStore.getState();
  const now = new Date().toISOString();
  sessionFlowLog("outbox_sender.attempt.begin", {
    messageId: entry.messageId,
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    senderActorId: entry.senderActorId,
    model: entry.model ?? null,
    attemptCount: entry.attemptCount,
    mentionActorCount: entry.mentionActorIds.length,
    attachmentUrlCount: entry.attachmentUrls.length,
    ...summarizeText(entry.content),
  });

  await store.updateState(entry.messageId, {
    state: "inFlight",
    lastAttemptAt: now,
  });

  try {
    const metadata = buildOutgoingMetadata(entry);
    await attemptSend(entry, metadata);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const nextAttempt = entry.attemptCount + 1;
    // A refusal is not a blip: the same answer is waiting at every attempt, so
    // the backoff only delays telling the user by ten minutes.
    const rejection = permanentSendRejection(e);
    sessionFlowError("outbox_sender.attempt.failed", e, {
      messageId: entry.messageId,
      sessionId: entry.sessionId,
      teamId: entry.teamId,
      nextAttempt,
      rejected: !!rejection,
      willRetry: !rejection && nextAttempt < OUTBOX_MAX_ATTEMPTS,
    });
    if (rejection) {
      const reason = describeSendRejection(rejection, (key, options) => i18n.t(key, options));
      await store.updateState(entry.messageId, {
        state: "failed",
        attemptCount: nextAttempt,
        lastError: reason,
        nextAttemptAt: null,
      });
      if (rejection.agentNotPermitted) keepRefusedDraft(entry, rejection.agentNotPermitted);
      // The bubble's dot carries the reason too, but it is 14px in the corner
      // of a message the user already stopped watching.
      void notifySendRejected(reason);
      return;
    }
    if (nextAttempt >= OUTBOX_MAX_ATTEMPTS) {
      await store.updateState(entry.messageId, {
        state: "failed",
        attemptCount: nextAttempt,
        lastError: msg,
        nextAttemptAt: null,
      });
    } else {
      const next = new Date(Date.now() + outboxBackoffMs(nextAttempt));
      await store.updateState(entry.messageId, {
        state: "pending",
        attemptCount: nextAttempt,
        lastError: msg,
        nextAttemptAt: next.toISOString(),
      });
    }
  }
}

async function tick(): Promise<void> {
  if (inflightTick) return;
  inflightTick = true;
  try {
    const nowMs = Date.now();
    const due: OutboxEntry[] = [];
    const deliveredToGc: string[] = [];

    for (const entry of Object.values(useOutboxStore.getState().byId)) {
      if (entry.state === "pending") {
        const due_at = entry.nextAttemptAt
          ? new Date(entry.nextAttemptAt).getTime()
          : 0;
        if (due_at <= nowMs) due.push(entry);
      } else if (entry.state === "delivered") {
        const since = nowMs - new Date(entry.updatedAt).getTime();
        if (since >= DELIVERED_GC_MS) deliveredToGc.push(entry.messageId);
      }
    }
    if (due.length > 0 || deliveredToGc.length > 0) {
      sessionFlowLog("outbox_sender.tick", {
        dueCount: due.length,
        deliveredToGcCount: deliveredToGc.length,
        dueMessageIds: due.map((entry) => entry.messageId),
      });
    }

    for (const id of deliveredToGc) {
      await useOutboxStore.getState().remove(id);
    }

    // Run sequentially — keeps Supabase load bounded and avoids interleaved
    // state transitions for the same row across overlapping attempts.
    for (const e of due) await attempt(e);
  } finally {
    inflightTick = false;
  }
}

/** Start the outbox sender loop. Idempotent — safe to call multiple times. */
export function startOutboxSender(): void {
  if (started) return;
  started = true;
  sessionFlowLog("outbox_sender.start");
  // Fire one tick immediately so a freshly-enqueued message goes out without
  // waiting up to TICK_MS — feels responsive.
  void tick();
  timer = setInterval(() => void tick(), TICK_MS);
}

/**
 * Flush due rows now. Call after `enqueue` so a new message does not sit until
 * the next `TICK_MS` interval (up to 1s of dead air after the bubble appears).
 * No-op until `startOutboxSender` has run; the start path already ticks once.
 */
export function kickOutboxSender(): void {
  if (!started) return;
  void tick();
}

/** Stop the loop. Useful in tests; not normally called in production. */
export function stopOutboxSender(): void {
  if (!started) return;
  started = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
