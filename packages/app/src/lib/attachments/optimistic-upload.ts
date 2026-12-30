/**
 * optimistic-upload.ts — Immediate optimistic bubble + background attachment
 * upload with progress, cancel, retry, and parallel runtime-hint warming.
 */

import { create as createMessage } from "@bufbuild/protobuf";
import i18n from "@/lib/i18n";
import { MessageKind, MessageSchema } from "@/lib/proto/teamclu_pb";
import { getBackend } from "@/lib/backend";
import {
  ATTACHMENT_UPLOAD_CONCURRENCY,
  attachmentUploadFailureDetail,
  isUploadTimeoutError,
  uploadAttachmentsWithConcurrency,
  type BatchUploadTask,
  type UploadedAttachment,
} from "@/lib/attachments/attachment-upload";
import { isImageFile, isImageFileName } from "@/lib/attachments/attachment-constants";
import {
  localAttachmentToken,
  type ComposerAttachment,
  type LocalPathAttachment,
} from "@/lib/attachments/composer-attachment";
import {
  outgoingAttachmentMeta,
  type OutgoingAttachmentMeta,
} from "@/lib/attachments/user-message-attachments";
import { getKnownLocalDaemonActorId } from "@/lib/daemon/local-daemon-identity";
import { notePendingAgentReplyTo } from "@/lib/messages/pending-agent-reply-to";
import { sessionFlowError, sessionFlowLog } from "@/lib/session/session-flow-log";
import { bumpSessionListLastMessage } from "@/lib/session/session-list-preview";
import { ensureSessionLiveSubscribed } from "@/lib/session/session-live-subscriptions";
import { resolveSessionWorkspaceHintForRuntimeStart } from "@/lib/teamclu/resolve-runtime-start-workspace";
import { useComposerDraftStore } from "@/stores/composer-draft-store";
import { useOutboxStore } from "@/stores/outbox-store";
import {
  usePendingAttachmentUploadStore,
  type PendingAttachmentItem,
  type PendingMessageUpload,
} from "@/stores/pending-attachment-upload-store";
import { useSessionMessageStore } from "@/stores/session-message-store";

export interface StartOptimisticAttachmentSendInput {
  messageId: string;
  sessionId: string;
  teamId: string;
  senderActorId: string;
  baseParts: string[];
  cloudFiles: File[];
  localFiles: LocalPathAttachment[];
  existingAttachmentUrls: string[];
  mentionActorIds: string[];
  displayMentionActorIds: string[];
  agentRuntimeIdsForSend: string[];
  model: string;
  outgoingMetadataBase: Record<string, unknown>;
  createdAt: bigint;
  draftTextSnapshot: string;
  originalFilesSnapshot: ComposerAttachment[];
  clearComposerOnSend: boolean;
}

function createImagePreviewUrl(file: File): string | undefined {
  if (!isImageFile(file)) return undefined;
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return undefined;
  }
  try {
    return URL.createObjectURL(file);
  } catch {
    return undefined;
  }
}

function buildFinalContentAndAttachments(
  entry: PendingMessageUpload,
  uploadedById: ReadonlyMap<string, UploadedAttachment>,
): {
  finalContent: string;
  attachmentUrls: string[];
  structuredAttachments: OutgoingAttachmentMeta[];
} {
  const parts = [...entry.baseParts];
  const attachmentUrls = [...entry.existingAttachmentUrls];
  const structuredAttachments: OutgoingAttachmentMeta[] = [];

  for (const item of entry.items) {
    const att = uploadedById.get(item.id) ?? item.uploaded;
    if (!att) continue;
    const tokenIsImage =
      att.mimeType.startsWith("image/") || isImageFileName(att.fileName);
    if (tokenIsImage) {
      parts.push(`[Image: ${att.fileName}] (url: ${att.signedUrl})`);
    } else {
      parts.push(`[Attachment: ${att.fileName}] (url: ${att.signedUrl})`);
    }
    attachmentUrls.push(att.signedUrl);
    const meta = outgoingAttachmentMeta(att);
    if (meta) structuredAttachments.push(meta);
  }

  for (const local of entry.localFiles) {
    parts.push(localAttachmentToken(local.name, local.path));
  }

  return {
    finalContent: parts.join("\n\n"),
    attachmentUrls,
    structuredAttachments,
  };
}

function formatUploadErrorText(error: unknown): string {
  if (isUploadTimeoutError(error)) {
    return i18n.t("chat.attachment.uploadTimeout", "上传超时，请重试");
  }
  return (
    attachmentUploadFailureDetail(error) ??
    i18n.t("chat.attachment.uploadFailedShort", "上传失败")
  );
}

/**
 * Append an optimistic bubble immediately and upload cloud attachments in the
 * background so the user gets instant feedback and can keep interacting.
 */
export function startOptimisticAttachmentSend(
  input: StartOptimisticAttachmentSendInput,
): void {
  const initialParts = [
    ...input.baseParts,
    ...input.localFiles.map((item) => localAttachmentToken(item.name, item.path)),
  ];
  const initialContent = initialParts.join("\n\n");

  const optimisticMessage = createMessage(MessageSchema, {
    messageId: input.messageId,
    sessionId: input.sessionId,
    senderActorId: input.senderActorId,
    kind: MessageKind.TEXT,
    content: initialContent,
    metadataJson: JSON.stringify(input.outgoingMetadataBase),
    createdAt: input.createdAt,
    model: input.model,
  });

  const items: PendingAttachmentItem[] = input.cloudFiles.map((file, index) => ({
    id: `${input.messageId}-att-${index}`,
    file,
    fileName: file.name,
    size: file.size,
    isImage: isImageFile(file),
    previewUrl: createImagePreviewUrl(file),
    status: "queued",
    loaded: 0,
    total: file.size,
    percent: 0,
  }));

  const entry: PendingMessageUpload = {
    messageId: input.messageId,
    sessionId: input.sessionId,
    teamId: input.teamId,
    senderActorId: input.senderActorId,
    baseParts: input.baseParts,
    localFiles: input.localFiles,
    existingAttachmentUrls: input.existingAttachmentUrls,
    mentionActorIds: input.mentionActorIds,
    displayMentionActorIds: input.displayMentionActorIds,
    agentRuntimeIdsForSend: input.agentRuntimeIdsForSend,
    model: input.model,
    outgoingMetadataBase: input.outgoingMetadataBase,
    createdAt: input.createdAt,
    optimisticMessage,
    draftTextSnapshot: input.draftTextSnapshot,
    originalFilesSnapshot: input.originalFilesSnapshot,
    clearComposerOnSend: input.clearComposerOnSend,
    items,
    status: "uploading",
    abortController: new AbortController(),
  };

  usePendingAttachmentUploadStore.getState().register(entry);
  useSessionMessageStore.getState().appendMessage(input.sessionId, optimisticMessage);

  // Kick off background upload — intentionally not awaited by sendIntoSession.
  void runPendingUpload(input.messageId);
}

/** Run (or resume on retry) uploads for a registered optimistic message. */
export async function runPendingUpload(messageId: string): Promise<void> {
  const store = usePendingAttachmentUploadStore.getState();
  const entry = store.byMessageId[messageId];
  if (!entry) return;

  const { signal } = entry.abortController;

  sessionFlowLog("send.attachments_upload.begin", {
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    messageId,
    pendingFileCount: entry.items.length,
    pendingFileNames: entry.items.map((item) => item.fileName),
  });

  // Warm session participants + workspace hint in parallel with upload so
  // outbox dequeue has zero extra serial cloud round-trips once upload ends.
  let warmedWorkspaceHint: string | null = null;
  if (entry.agentRuntimeIdsForSend.length > 0) {
    void getBackend()
      .sessionMembers.listParticipants(entry.sessionId)
      .catch(() => {});
    void resolveSessionWorkspaceHintForRuntimeStart({
      teamId: entry.teamId,
      sessionId: entry.sessionId,
      agentActorIds: entry.agentRuntimeIdsForSend,
      localDaemonActorId: getKnownLocalDaemonActorId(),
    })
      .then((hint) => {
        if (hint) warmedWorkspaceHint = hint;
      })
      .catch(() => {});
  }

  const tasks: BatchUploadTask[] = entry.items.map((item) => ({
    id: item.id,
    file: item.file,
    existing: item.status === "uploaded" ? item.uploaded : undefined,
  }));

  const { results, failures, cancelled } = await uploadAttachmentsWithConcurrency(
    tasks,
    {
      teamId: entry.teamId,
      sessionId: entry.sessionId,
      signal,
      concurrency: ATTACHMENT_UPLOAD_CONCURRENCY,
    },
    {
      onStart: (id) => {
        usePendingAttachmentUploadStore.getState().updateItem(messageId, id, {
          status: "uploading",
          error: undefined,
        });
      },
      onProgress: (id, progress) => {
        usePendingAttachmentUploadStore.getState().updateItem(messageId, id, {
          status: "uploading",
          loaded: progress.loaded,
          total: progress.total,
          percent: progress.percent ?? 0,
        });
      },
      onUploaded: (id, uploaded) => {
        usePendingAttachmentUploadStore.getState().updateItem(messageId, id, {
          status: "uploaded",
          loaded: uploaded.size,
          total: uploaded.size,
          percent: 100,
          uploaded,
          error: undefined,
        });
      },
      onFailed: (id, error) => {
        usePendingAttachmentUploadStore.getState().updateItem(messageId, id, {
          status: "failed",
          error: formatUploadErrorText(error),
        });
      },
    },
  );

  // Re-check store: user may have cancelled while the last promise settled.
  const latest = usePendingAttachmentUploadStore.getState().byMessageId[messageId];
  if (!latest || cancelled || signal.aborted) {
    return;
  }

  if (failures.size > 0) {
    const firstError = failures.values().next().value;
    const detail = formatUploadErrorText(firstError);
    usePendingAttachmentUploadStore
      .getState()
      .setUploadStatus(messageId, "failed", detail);

    sessionFlowError("send.attachments_upload.failed", firstError, {
      sessionId: latest.sessionId,
      teamId: latest.teamId,
      messageId,
      failedCount: failures.size,
      totalCount: latest.items.length,
    });
    console.error("[ChatPanel] attachment upload failed:", firstError);

    const { toast } = await import("sonner");
    const retryHint = i18n.t(
      "chat.toast.attachmentUploadFailedRetryHint",
      "可在消息气泡上点击重试或取消。",
    );
    toast.error(
      i18n.t("chat.toast.attachmentUploadFailed", "附件上传失败，消息未发送"),
      { description: detail ? `${detail} · ${retryHint}` : retryHint },
    );
    return;
  }

  sessionFlowLog("send.attachments_upload.ok", {
    sessionId: latest.sessionId,
    teamId: latest.teamId,
    messageId,
    uploadedCount: results.size,
  });

  const { finalContent, attachmentUrls, structuredAttachments } =
    buildFinalContentAndAttachments(latest, results);

  const finalMetadata = {
    ...latest.outgoingMetadataBase,
    ...(attachmentUrls.length > 0 ? { attachment_urls: attachmentUrls } : {}),
    ...(structuredAttachments.length > 0
      ? { attachments: structuredAttachments }
      : {}),
  };

  const finalMsg = createMessage(MessageSchema, {
    messageId: latest.messageId,
    sessionId: latest.sessionId,
    senderActorId: latest.senderActorId,
    kind: MessageKind.TEXT,
    content: finalContent,
    metadataJson: JSON.stringify(finalMetadata),
    createdAt: latest.createdAt,
    model: latest.model,
  });

  // Update the optimistic bubble in place, then release pending upload state
  // and hand off to the outbox sender.
  useSessionMessageStore.getState().replaceMessage(latest.sessionId, finalMsg);
  usePendingAttachmentUploadStore.getState().remove(messageId);

  void ensureSessionLiveSubscribed(latest.teamId, latest.sessionId).catch(
    (subscribeError) => {
      sessionFlowError("send.subscribe_live.best_effort_failed", subscribeError, {
        sessionId: latest.sessionId,
        teamId: latest.teamId,
      });
    },
  );

  try {
    await useOutboxStore.getState().enqueue({
      messageId: latest.messageId,
      teamId: latest.teamId,
      sessionId: latest.sessionId,
      senderActorId: latest.senderActorId,
      content: finalContent,
      model: latest.model || null,
      mentionActorIds: latest.mentionActorIds,
      displayMentionActorIds: latest.displayMentionActorIds,
      attachmentUrls,
      ...(structuredAttachments.length > 0
        ? { attachments: structuredAttachments }
        : {}),
      workspaceIdHint: warmedWorkspaceHint,
    });
    if (latest.agentRuntimeIdsForSend.length > 0) {
      notePendingAgentReplyTo(
        latest.sessionId,
        latest.agentRuntimeIdsForSend,
        latest.messageId,
      );
    }
    bumpSessionListLastMessage(latest.sessionId, finalContent, {
      at: new Date().toISOString(),
      markUnread: false,
    });
  } catch (error) {
    sessionFlowError("send.failed_after_attachment_upload", error, {
      sessionId: latest.sessionId,
      teamId: latest.teamId,
      messageId,
    });
    console.error("[ChatPanel] outbox enqueue after attachment upload failed:", error);
  }
}

/** Retry only the failed/remaining files of an optimistic attachment message. */
export function retryPendingAttachmentUpload(messageId: string): void {
  const prepared = usePendingAttachmentUploadStore
    .getState()
    .prepareRetry(messageId);
  if (!prepared) return;
  void runPendingUpload(messageId);
}

/** Cancel an in-progress or failed attachment upload, removing the optimistic
 * bubble and restoring the draft if the composer is still empty. */
export function cancelPendingAttachmentUpload(messageId: string): void {
  const entry = usePendingAttachmentUploadStore.getState().byMessageId[messageId];
  if (!entry) return;

  entry.abortController.abort();
  usePendingAttachmentUploadStore.getState().remove(messageId);
  useSessionMessageStore
    .getState()
    .removeMessageById(entry.sessionId, messageId);

  if (entry.clearComposerOnSend) {
    const draft = useComposerDraftStore.getState();
    const hasCurrentText = draft.text(entry.sessionId).trim().length > 0;
    const hasCurrentFiles = draft.files(entry.sessionId).length > 0;
    if (!hasCurrentText && !hasCurrentFiles) {
      draft.restore(
        entry.sessionId,
        entry.draftTextSnapshot,
        entry.originalFilesSnapshot,
      );
    }
  }

  sessionFlowLog("send.attachments_upload.cancelled", {
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    messageId,
  });
}
