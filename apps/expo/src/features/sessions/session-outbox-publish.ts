import { CloudApiError } from "../../lib/cloud-api/client";
import { attachmentMetadata } from "./message-attachments";
import type { OutboxRow } from "./outbox-db";
import { PermanentOutboxError } from "./outbox-sender";
import type { createCloudSessionsApi } from "./cloud-api";

type SessionsApi = ReturnType<typeof createCloudSessionsApi>;

/**
 * The stored message's `metadata` for an outbox row. Files ride here (iOS +
 * desktop keys) — FC drops a top-level `attachments`.
 */
export function outboxRowMetadata(row: Pick<OutboxRow, "mentionActorIds" | "attachments">): Record<string, unknown> {
  return {
    mention_actor_ids: row.mentionActorIds,
    ...attachmentMetadata(row.attachments.length > 0 ? row.attachments : undefined),
  };
}

/**
 * Delivers one outbox row: the REST insert *is* the send.
 *
 * FC fans the stored row out — the `session/live` event (#2127: members may
 * not publish there themselves; the broker drops it silently), the agent
 * inbox, pushes — so the client publishes nothing over MQTT, and sending works
 * whenever HTTP does, whatever state the realtime socket is in.
 *
 * Replays are idempotent: the client-generated message id is the row's
 * primary key and the `Idempotency-Key`. A 409 means an earlier attempt landed
 * (its response was lost), so the row is delivered. A refusal retrying cannot
 * fix (400/403/404/413/422) fails the row at once so the user can see it.
 */
export async function sendOutboxRowViaRest(
  row: OutboxRow,
  api: Pick<SessionsApi, "insertOutgoingMessage">,
): Promise<void> {
  try {
    await api.insertOutgoingMessage({
      id: row.messageId,
      teamId: row.teamId,
      sessionId: row.sessionId,
      senderActorId: row.senderActorId,
      content: row.content,
      createdAt: new Date(row.createdAt).toISOString(),
      metadata: outboxRowMetadata(row),
      replyToMessageId: row.replyToMessageId,
    });
  } catch (error) {
    if (error instanceof CloudApiError) {
      if (error.status === 409) return;
      if ([400, 403, 404, 413, 422].includes(error.status)) {
        throw new PermanentOutboxError(error.message);
      }
    }
    throw error;
  }
}
