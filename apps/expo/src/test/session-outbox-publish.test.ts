import { describe, expect, it, vi } from "vitest";

import { CloudApiError } from "../lib/cloud-api/client";
import type { OutboxRow } from "../features/sessions/outbox-db";
import { PermanentOutboxError } from "../features/sessions/outbox-sender";
import { sendOutboxRowViaRest } from "../features/sessions/session-outbox-publish";

function row(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    messageId: "msg-1",
    sessionId: "session-1",
    teamId: "team-1",
    senderActorId: "member-1",
    content: "hello",
    mentionActorIds: ["agent-1"],
    replyToMessageId: "msg-0",
    attachments: [],
    state: "pending",
    attemptCount: 0,
    lastError: null,
    lastAttemptAt: null,
    nextAttemptAt: null,
    createdAt: 1_747_642_000_000,
    ...overrides,
  };
}

describe("sendOutboxRowViaRest", () => {
  it("replays the REST insert with the row's stable id, mentions and attachments", async () => {
    const api = { insertOutgoingMessage: vi.fn().mockResolvedValue(undefined) };

    await sendOutboxRowViaRest(
      row({ attachments: [{ url: "https://s/p.png", path: "team-1/session-1/p.png", mime: "image/png", size: 3 }] }),
      api,
    );

    expect(api.insertOutgoingMessage).toHaveBeenCalledWith({
      id: "msg-1",
      teamId: "team-1",
      sessionId: "session-1",
      senderActorId: "member-1",
      content: "hello",
      createdAt: new Date(1_747_642_000_000).toISOString(),
      replyToMessageId: "msg-0",
      metadata: {
        mention_actor_ids: ["agent-1"],
        attachments: [{ filename: "p.png", mime: "image/png", size: 3, bucket_path: "team-1/session-1/p.png" }],
        attachment_urls: ["https://s/p.png"],
      },
    });
  });

  it("treats 409 as delivered: an earlier attempt already stored this id", async () => {
    const api = { insertOutgoingMessage: vi.fn().mockRejectedValue(new CloudApiError(409, "dup", "conflict")) };
    await expect(sendOutboxRowViaRest(row(), api)).resolves.toBeUndefined();
  });

  it("fails permanently on a refusal retrying cannot fix", async () => {
    const api = { insertOutgoingMessage: vi.fn().mockRejectedValue(new CloudApiError(403, "no", "forbidden")) };
    await expect(sendOutboxRowViaRest(row(), api)).rejects.toBeInstanceOf(PermanentOutboxError);
  });

  it.each([408, 429, 500, 503])("leaves %i retryable", async (status) => {
    const api = { insertOutgoingMessage: vi.fn().mockRejectedValue(new CloudApiError(status, "later")) };
    const error = await sendOutboxRowViaRest(row(), api).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).not.toBeInstanceOf(PermanentOutboxError);
  });

  it("leaves a network failure retryable", async () => {
    const api = { insertOutgoingMessage: vi.fn().mockRejectedValue(new TypeError("Network request failed")) };
    await expect(sendOutboxRowViaRest(row(), api)).rejects.toBeInstanceOf(TypeError);
  });
});
