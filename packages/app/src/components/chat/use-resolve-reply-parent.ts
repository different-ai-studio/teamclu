import * as React from "react";
import { getBackend } from "@/lib/backend";
import type { Message } from "@/stores/session-types";

export type ReplyParentView = {
  id: string;
  senderActorId: string;
  content: string;
};

/**
 * Prefer the in-window parent; on miss, soft-fetch GET /v1/messages/:id once
 * so quote strips still render when the parent sits outside the loaded page.
 */
export function useResolveReplyParent(
  replyToMessageId: string | null | undefined,
  replyToMessage: Message | null | undefined,
): ReplyParentView | null {
  const local = React.useMemo<ReplyParentView | null>(() => {
    if (!replyToMessage) return null;
    return {
      id: replyToMessage.id,
      senderActorId: replyToMessage.senderActorId ?? "",
      content: replyToMessage.content || "",
    };
  }, [replyToMessage]);

  const parentId = replyToMessageId?.trim() || "";
  const [fetched, setFetched] = React.useState<ReplyParentView | null>(null);
  const [fetchFailed, setFetchFailed] = React.useState(false);

  React.useEffect(() => {
    setFetched(null);
    setFetchFailed(false);
  }, [parentId]);

  React.useEffect(() => {
    if (local || !parentId || fetchFailed) return;
    let cancelled = false;
    void getBackend()
      .messages.getMessage(parentId)
      .then((row) => {
        if (cancelled) return;
        if (!row) {
          setFetchFailed(true);
          return;
        }
        setFetched({
          id: row.id,
          senderActorId: row.sender_actor_id ?? "",
          content: row.content || "",
        });
      })
      .catch(() => {
        if (!cancelled) setFetchFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [local, parentId, fetchFailed]);

  if (local) return local;
  if (fetched) return fetched;
  // Keep a clickable placeholder while loading / after soft failure so the
  // quote affordance is still visible when only the id is known.
  if (parentId) {
    return { id: parentId, senderActorId: "", content: "" };
  }
  return null;
}
