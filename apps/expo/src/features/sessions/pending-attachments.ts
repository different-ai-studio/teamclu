import type { UploadedAttachment } from "./attachment-upload";

/**
 * Process-local registry of attachments the user has uploaded but not
 * yet sent. Keyed by `<teamId>:<sessionId>`. Drained by the send path
 * each time an outgoing message is dispatched.
 *
 * Lives outside React state so that the AttachmentDrawer route (a
 * separate modal) can drop entries here while the underlying detail
 * route picks them up on send. We don't persist across app restarts
 * — that's the same behavior as iOS, where the draft attachment list
 * is composer-local and is cleared on dismiss.
 */
type Listener = (key: string) => void;

const pending = new Map<string, UploadedAttachment[]>();
const listeners = new Set<Listener>();
const EMPTY_ATTACHMENTS: readonly UploadedAttachment[] = [];

function key(teamId: string, sessionId: string): string {
  return `${teamId}:${sessionId}`;
}

export function appendPendingAttachment(
  teamId: string,
  sessionId: string,
  attachment: UploadedAttachment,
): void {
  const k = key(teamId, sessionId);
  const next = [...(pending.get(k) ?? []), attachment];
  pending.set(k, next);
  for (const listener of listeners) listener(k);
}

export function takePendingAttachments(
  teamId: string,
  sessionId: string,
): UploadedAttachment[] {
  const k = key(teamId, sessionId);
  const value = pending.get(k) ?? [];
  pending.delete(k);
  if (value.length > 0) {
    for (const listener of listeners) listener(k);
  }
  return value;
}

export function getPendingAttachmentSnapshot(
  teamId: string,
  sessionId: string,
): readonly UploadedAttachment[] {
  return pending.get(key(teamId, sessionId)) ?? EMPTY_ATTACHMENTS;
}

export function peekPendingAttachments(
  teamId: string,
  sessionId: string,
): UploadedAttachment[] {
  return [...(pending.get(key(teamId, sessionId)) ?? [])];
}

export function removePendingAttachment(
  teamId: string,
  sessionId: string,
  path: string,
): void {
  const k = key(teamId, sessionId);
  const current = pending.get(k) ?? [];
  const next = current.filter((attachment) => attachment.path !== path);
  if (next.length === current.length) return;
  if (next.length > 0) {
    pending.set(k, next);
  } else {
    pending.delete(k);
  }
  for (const listener of listeners) listener(k);
}

export function subscribePendingAttachments(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Files still uploading for a session's composer. The + sheet closes the
 * moment something is picked and the upload carries on behind it; the tray
 * shows these as spinner tiles (send waits for them) until each lands in
 * `pending` or fails.
 */
export type UploadingAttachment = { id: string; localUri: string; mime?: string };

const uploading = new Map<string, UploadingAttachment[]>();
const EMPTY_UPLOADING: readonly UploadingAttachment[] = [];
let uploadCounter = 0;

export function beginAttachmentUpload(
  teamId: string,
  sessionId: string,
  localUri: string,
  mime?: string,
): string {
  uploadCounter += 1;
  const id = `upload-${uploadCounter}`;
  const k = key(teamId, sessionId);
  uploading.set(k, [...(uploading.get(k) ?? []), { id, localUri, mime }]);
  for (const listener of listeners) listener(k);
  return id;
}

export function endAttachmentUpload(teamId: string, sessionId: string, id: string): void {
  const k = key(teamId, sessionId);
  const next = (uploading.get(k) ?? []).filter((entry) => entry.id !== id);
  if (next.length > 0) uploading.set(k, next);
  else uploading.delete(k);
  for (const listener of listeners) listener(k);
}

export function getUploadingAttachmentSnapshot(
  teamId: string,
  sessionId: string,
): readonly UploadingAttachment[] {
  return uploading.get(key(teamId, sessionId)) ?? EMPTY_UPLOADING;
}
