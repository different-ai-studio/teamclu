import { BackendError } from "@/lib/backend/errors";
import { CloudApiError } from "@/lib/backend/cloud-api/http";

/**
 * Narrow detector for Cloud insert failures caused by a missing/invalid
 * `reply_to_message_id` FK. Used to strip the quote and retry once so a
 * stale parent never blocks the send itself.
 */
export function isReplyToFkFailure(
  error: unknown,
  hadReplyTo: boolean,
): boolean {
  if (!hadReplyTo) return false;

  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (error instanceof BackendError) {
    if (error.code) parts.push(error.code);
    if (error.category) parts.push(error.category);
  }
  if (error instanceof CloudApiError) {
    parts.push(error.code, String(error.status));
    if (error.details) parts.push(JSON.stringify(error.details));
  } else if (error && typeof error === "object") {
    const rec = error as { code?: unknown; details?: unknown; status?: unknown };
    if (typeof rec.code === "string") parts.push(rec.code);
    if (rec.status != null) parts.push(String(rec.status));
    if (rec.details != null) parts.push(JSON.stringify(rec.details));
  }

  const blob = parts.join(" ").toLowerCase();
  if (!blob.trim()) return false;

  if (blob.includes("23503")) return true;
  if (blob.includes("messages_reply_to_message_id_fkey")) return true;
  if (blob.includes("reply_to_message_id") && blob.includes("foreign key")) {
    return true;
  }
  if (blob.includes("reply_to_message_id") && blob.includes("violat")) {
    return true;
  }
  return false;
}
