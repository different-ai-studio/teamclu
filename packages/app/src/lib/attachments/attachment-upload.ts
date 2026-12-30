/**
 * attachment-upload.ts — Upload attachments with progress, timeout, cancel, and concurrency cap.
 */

import { getBackend } from "@/lib/backend";
import type { AttachmentUploadProgress } from "@/lib/backend/types";
import { CloudApiError } from "@/lib/backend/cloud-api/http";
import { compressImageForUpload } from "@/lib/attachments/image-compress";

export interface UploadedAttachment {
  attachmentId: string;
  fileName: string;
  signedUrl: string;
  mimeType: string;
  size: number;
}

export interface UploadAttachmentOptions {
  teamId: string;
  sessionId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (progress: AttachmentUploadProgress) => void;
}

/** Cap concurrent uploads so a batch of large files does not saturate the link. */
export const ATTACHMENT_UPLOAD_CONCURRENCY = 3;

/** Stall timeout per file upload (resets as upload bytes progress). */
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;

const GENERIC_UPLOAD_ERRORS = new Set([
  "cloud api request failed.",
  "internal server error",
]);

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Upload cancelled", "AbortError");
  }
  const err = new Error("Upload cancelled");
  err.name = "AbortError";
  return err;
}

export function isUploadCancelledError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === "AbortError" || code === "upload_cancelled";
}

export function isUploadTimeoutError(error: unknown): boolean {
  if (error instanceof CloudApiError) {
    return error.code === "upload_timeout" || error.status === 408;
  }
  if (!error || typeof error !== "object") return false;
  return (error as { code?: unknown }).code === "upload_timeout";
}

/** Server message worth showing under the upload-failed toast. Generic
 * fallbacks are omitted so the toast stays the one sentence the user needs. */
export function attachmentUploadFailureDetail(error: unknown): string | undefined {
  if (isUploadCancelledError(error)) return undefined;
  if (!(error instanceof Error)) return undefined;
  const oneLine = error.message.replace(/\s+/g, " ").trim();
  if (!oneLine || GENERIC_UPLOAD_ERRORS.has(oneLine.toLowerCase())) return undefined;
  return oneLine.length > 180 ? `${oneLine.slice(0, 177)}…` : oneLine;
}

export async function uploadAttachment(
  file: File,
  { teamId, sessionId, signal, timeoutMs, onProgress }: UploadAttachmentOptions,
): Promise<UploadedAttachment> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const toUpload = file.type.startsWith("image/")
    ? await compressImageForUpload(file)
    : file;
  if (signal?.aborted) {
    throw createAbortError();
  }
  return getBackend().attachments.uploadAttachment({
    file: toUpload,
    teamId,
    sessionId,
    signal,
    timeoutMs: timeoutMs ?? ATTACHMENT_UPLOAD_TIMEOUT_MS,
    onProgress,
  });
}

export interface BatchUploadTask {
  id: string;
  file: File;
  /** Already-uploaded result (e.g. preserved from an earlier partial attempt). */
  existing?: UploadedAttachment;
}

export interface BatchUploadCallbacks {
  onStart?: (id: string) => void;
  onProgress?: (id: string, progress: AttachmentUploadProgress) => void;
  onUploaded?: (id: string, uploaded: UploadedAttachment) => void;
  onFailed?: (id: string, error: unknown) => void;
}

/**
 * Upload a batch of files with bounded concurrency. Preserves already-uploaded
 * items so retrying after a partial failure only uploads the remaining files.
 */
export async function uploadAttachmentsWithConcurrency(
  tasks: readonly BatchUploadTask[],
  options: {
    teamId: string;
    sessionId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    concurrency?: number;
    uploader?: typeof uploadAttachment;
  },
  callbacks: BatchUploadCallbacks = {},
): Promise<{
  results: Map<string, UploadedAttachment>;
  failures: Map<string, unknown>;
  cancelled: boolean;
}> {
  const results = new Map<string, UploadedAttachment>();
  const failures = new Map<string, unknown>();
  const queue: BatchUploadTask[] = [];

  for (const task of tasks) {
    if (task.existing) {
      results.set(task.id, task.existing);
    } else {
      queue.push(task);
    }
  }

  if (queue.length === 0) {
    return { results, failures, cancelled: false };
  }

  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? ATTACHMENT_UPLOAD_CONCURRENCY, queue.length),
  );
  const uploader = options.uploader ?? uploadAttachment;
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < queue.length) {
      if (options.signal?.aborted) return;
      const task = queue[nextIndex++]!;
      callbacks.onStart?.(task.id);
      try {
        const uploaded = await uploader(task.file, {
          teamId: options.teamId,
          sessionId: options.sessionId,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          onProgress: (progress) => callbacks.onProgress?.(task.id, progress),
        });
        results.set(task.id, uploaded);
        callbacks.onUploaded?.(task.id, uploaded);
      } catch (error) {
        if (isUploadCancelledError(error) || options.signal?.aborted) {
          return;
        }
        failures.set(task.id, error);
        callbacks.onFailed?.(task.id, error);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return {
    results,
    failures,
    cancelled: Boolean(options.signal?.aborted),
  };
}
