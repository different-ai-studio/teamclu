import { create } from "zustand";
import type { Message } from "@/lib/proto/teamclu_pb";
import type { UploadedAttachment } from "@/lib/attachments/attachment-upload";
import type {
  ComposerAttachment,
  LocalPathAttachment,
} from "@/lib/attachments/composer-attachment";

export type PendingAttachmentItemStatus =
  | "queued"
  | "uploading"
  | "uploaded"
  | "failed";

export interface PendingAttachmentItem {
  id: string;
  file: File;
  fileName: string;
  size: number;
  isImage: boolean;
  /** Local blob preview URL for image files while uploading. Revoked on cleanup. */
  previewUrl?: string;
  status: PendingAttachmentItemStatus;
  loaded: number;
  total: number;
  /** 0–100 integer percentage. */
  percent: number;
  uploaded?: UploadedAttachment;
  error?: string;
}

export type PendingMessageUploadStatus = "uploading" | "failed";

export interface PendingMessageUpload {
  messageId: string;
  sessionId: string;
  teamId: string;
  senderActorId: string;
  /** Base text/mention parts before cloud/local attachment tokens are appended. */
  baseParts: string[];
  localFiles: LocalPathAttachment[];
  existingAttachmentUrls: string[];
  mentionActorIds: string[];
  displayMentionActorIds: string[];
  agentRuntimeIdsForSend: string[];
  model: string;
  outgoingMetadataBase: Record<string, unknown>;
  createdAt: bigint;
  /** The optimistic proto message appended before upload finished (for reload preservation). */
  optimisticMessage: Message;
  draftTextSnapshot: string;
  originalFilesSnapshot: ComposerAttachment[];
  clearComposerOnSend: boolean;
  items: PendingAttachmentItem[];
  status: PendingMessageUploadStatus;
  error?: string;
  abortController: AbortController;
}

interface PendingAttachmentUploadStore {
  byMessageId: Record<string, PendingMessageUpload>;
  register: (entry: PendingMessageUpload) => void;
  updateItem: (
    messageId: string,
    itemId: string,
    patch: Partial<
      Pick<
        PendingAttachmentItem,
        "status" | "loaded" | "total" | "percent" | "uploaded" | "error"
      >
    >,
  ) => void;
  setUploadStatus: (
    messageId: string,
    status: PendingMessageUploadStatus,
    error?: string,
  ) => void;
  prepareRetry: (messageId: string) => PendingMessageUpload | null;
  remove: (messageId: string) => PendingMessageUpload | null;
}

function revokeEntryPreviewUrls(entry: PendingMessageUpload | undefined): void {
  if (!entry || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") {
    return;
  }
  for (const item of entry.items) {
    if (item.previewUrl) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // Ignore invalid/already-revoked object URLs.
      }
    }
  }
}

export const usePendingAttachmentUploadStore = create<PendingAttachmentUploadStore>(
  (set, get) => ({
    byMessageId: {},

    register: (entry) => {
      set((s) => ({
        byMessageId: { ...s.byMessageId, [entry.messageId]: entry },
      }));
    },

    updateItem: (messageId, itemId, patch) => {
      const entry = get().byMessageId[messageId];
      if (!entry) return;
      let changed = false;
      const items = entry.items.map((item) => {
        if (item.id !== itemId) return item;
        const next = { ...item, ...patch };
        if (
          next.status === item.status &&
          next.loaded === item.loaded &&
          next.total === item.total &&
          next.percent === item.percent &&
          next.uploaded === item.uploaded &&
          next.error === item.error
        ) {
          return item;
        }
        changed = true;
        return next;
      });
      if (!changed) return;
      set((s) => {
        const cur = s.byMessageId[messageId];
        if (!cur) return s;
        return {
          byMessageId: {
            ...s.byMessageId,
            [messageId]: { ...cur, items },
          },
        };
      });
    },

    setUploadStatus: (messageId, status, error) => {
      const entry = get().byMessageId[messageId];
      if (!entry) return;
      set((s) => {
        const cur = s.byMessageId[messageId];
        if (!cur) return s;
        return {
          byMessageId: {
            ...s.byMessageId,
            [messageId]: { ...cur, status, error },
          },
        };
      });
    },

    prepareRetry: (messageId) => {
      const entry = get().byMessageId[messageId];
      if (!entry || entry.status !== "failed") return null;
      const abortController = new AbortController();
      const items: PendingAttachmentItem[] = entry.items.map((item) =>
        item.status === "uploaded" && item.uploaded
          ? item
          : {
              ...item,
              status: "queued",
              loaded: 0,
              percent: 0,
              error: undefined,
            },
      );
      const next: PendingMessageUpload = {
        ...entry,
        status: "uploading",
        error: undefined,
        abortController,
        items,
      };
      set((s) => ({
        byMessageId: { ...s.byMessageId, [messageId]: next },
      }));
      return next;
    },

    remove: (messageId) => {
      const prev = get().byMessageId[messageId] ?? null;
      if (!prev) return null;
      revokeEntryPreviewUrls(prev);
      set((s) => {
        if (!(messageId in s.byMessageId)) return s;
        const next = { ...s.byMessageId };
        delete next[messageId];
        return { byMessageId: next };
      });
      return prev;
    },
  }),
);

/** Compute overall upload summary for a pending message upload. */
export function summarizePendingUpload(entry: PendingMessageUpload): {
  totalCount: number;
  completedCount: number;
  failedCount: number;
  overallPercent: number;
} {
  const totalCount = entry.items.length;
  if (totalCount === 0) {
    return { totalCount: 0, completedCount: 0, failedCount: 0, overallPercent: 100 };
  }
  let completedCount = 0;
  let failedCount = 0;
  let totalBytes = 0;
  let loadedBytes = 0;
  let percentSum = 0;

  for (const item of entry.items) {
    if (item.status === "uploaded") completedCount += 1;
    if (item.status === "failed") failedCount += 1;
    const itemTotal = item.total > 0 ? item.total : item.size;
    totalBytes += itemTotal;
    loadedBytes +=
      item.status === "uploaded"
        ? itemTotal
        : Math.min(item.loaded, itemTotal || item.loaded);
    percentSum += item.status === "uploaded" ? 100 : item.percent;
  }

  const overallPercent =
    totalBytes > 0
      ? Math.min(100, Math.max(0, Math.round((loadedBytes / totalBytes) * 100)))
      : Math.min(100, Math.max(0, Math.round(percentSum / totalCount)));

  return { totalCount, completedCount, failedCount, overallPercent };
}
