import { describe, expect, it } from "vitest";
import { BackendError } from "@/lib/backend/errors";
import { CloudApiError } from "@/lib/backend/cloud-api/http";
import { isReplyToFkFailure } from "@/lib/messages/is-reply-to-fk-failure";

describe("isReplyToFkFailure", () => {
  it("ignores failures when no reply_to was sent", () => {
    expect(
      isReplyToFkFailure(
        new CloudApiError(500, "internal", "messages_reply_to_message_id_fkey", null),
        false,
      ),
    ).toBe(false);
  });

  it("matches postgres FK text and 23503", () => {
    expect(
      isReplyToFkFailure(
        new Error(
          'insert or update on table "messages" violates foreign key constraint "messages_reply_to_message_id_fkey"',
        ),
        true,
      ),
    ).toBe(true);
    expect(
      isReplyToFkFailure(
        new CloudApiError(500, "internal", "boom", null, { upstreamCode: "23503" }),
        true,
      ),
    ).toBe(true);
  });

  it("does not match unrelated conflicts", () => {
    expect(
      isReplyToFkFailure(
        new BackendError({
          category: "Conflict",
          operation: "insert",
          message: "duplicate key",
          code: "23505",
        }),
        true,
      ),
    ).toBe(false);
  });
});
