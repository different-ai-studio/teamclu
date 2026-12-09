/**
 * One-shot "please rate" nudge for feedback thumbs.
 *
 * Armed only when a live AGENT_REPLY lands in the message store. History
 * loads go through `setMessages`, which clears the pending id — so a session
 * refresh never replays the animation.
 */
let pendingMessageId: string | null = null;

export function armFeedbackNudge(messageId: string): void {
  const id = messageId.trim();
  if (!id) return;
  pendingMessageId = id;
}

/** Consume the pending nudge if it targets this message. */
export function takeFeedbackNudge(messageId: string): boolean {
  const id = messageId.trim();
  if (!id || pendingMessageId !== id) return false;
  pendingMessageId = null;
  return true;
}

export function clearFeedbackNudge(): void {
  pendingMessageId = null;
}

/** Test helper. */
export function peekFeedbackNudge(): string | null {
  return pendingMessageId;
}
