import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { create as createMessage } from "@bufbuild/protobuf";
import { MessageKind, MessageSchema } from "@/lib/proto/teamclu_pb";
import { usePendingAttachmentUploadStore } from "@/stores/pending-attachment-upload-store";

const actionMocks = vi.hoisted(() => ({
  cancelPendingAttachmentUpload: vi.fn(),
  retryPendingAttachmentUpload: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      let text = typeof fallback === "string" ? fallback : _key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          text = text.replace(`{{${k}}}`, String(v));
        }
      }
      return text;
    },
  }),
}));

vi.mock("@/lib/attachments/optimistic-upload", () => ({
  cancelPendingAttachmentUpload: actionMocks.cancelPendingAttachmentUpload,
  retryPendingAttachmentUpload: actionMocks.retryPendingAttachmentUpload,
}));

import { PendingAttachmentUploadSection } from "../PendingAttachmentUploadSection";
import { MessageStatusDot } from "../MessageStatusDot";

function makeEntry(overrides: Partial<Parameters<ReturnType<typeof usePendingAttachmentUploadStore.getState>["register"]>[0]> = {}) {
  const file1 = new File([new Uint8Array(100)], "video.mp4", { type: "video/mp4" });
  const file2 = new File([new Uint8Array(100)], "notes.pdf", { type: "application/pdf" });
  return {
    messageId: "msg-up-1",
    sessionId: "sess-1",
    teamId: "team-1",
    senderActorId: "member-1",
    baseParts: ["看看"],
    localFiles: [],
    existingAttachmentUrls: [],
    mentionActorIds: [],
    displayMentionActorIds: [],
    agentRuntimeIdsForSend: [],
    model: "",
    outgoingMetadataBase: {},
    createdAt: BigInt(1),
    optimisticMessage: createMessage(MessageSchema, {
      messageId: "msg-up-1",
      sessionId: "sess-1",
      senderActorId: "member-1",
      kind: MessageKind.TEXT,
      content: "看看",
      createdAt: BigInt(1),
    }),
    draftTextSnapshot: "看看",
    originalFilesSnapshot: [],
    clearComposerOnSend: true,
    items: [
      {
        id: "i1",
        file: file1,
        fileName: "video.mp4",
        size: 100,
        isImage: false,
        status: "uploaded" as const,
        loaded: 100,
        total: 100,
        percent: 100,
      },
      {
        id: "i2",
        file: file2,
        fileName: "notes.pdf",
        size: 100,
        isImage: false,
        status: "uploading" as const,
        loaded: 30,
        total: 100,
        percent: 30,
      },
    ],
    status: "uploading" as const,
    abortController: new AbortController(),
    ...overrides,
  };
}

describe("PendingAttachmentUploadSection & MessageStatusDot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePendingAttachmentUploadStore.setState({ byMessageId: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders per-file progress, summary count/percent, and cancel action while uploading", () => {
    usePendingAttachmentUploadStore.getState().register(makeEntry());

    render(<PendingAttachmentUploadSection messageId="msg-up-1" surface="self" hasTextContent />);

    expect(screen.getByText("video.mp4")).toBeTruthy();
    expect(screen.getByText("notes.pdf")).toBeTruthy();
    expect(screen.getByText("30%")).toBeTruthy();
    expect(screen.getByTestId("pending-upload-summary")).toHaveTextContent("上传中 1/2 · 65%");

    fireEvent.click(screen.getByTestId("pending-upload-cancel"));
    expect(actionMocks.cancelPendingAttachmentUpload).toHaveBeenCalledWith("msg-up-1");
  });

  it("renders error detail, retry button, and cancel button when upload fails", () => {
    usePendingAttachmentUploadStore.getState().register(
      makeEntry({
        status: "failed",
        error: "上传超时，请重试",
        items: [
          {
            id: "i1",
            file: new File([new Uint8Array(100)], "video.mp4", { type: "video/mp4" }),
            fileName: "video.mp4",
            size: 100,
            isImage: false,
            status: "failed",
            loaded: 20,
            total: 100,
            percent: 20,
            error: "上传超时，请重试",
          },
        ],
      }),
    );

    render(<PendingAttachmentUploadSection messageId="msg-up-1" surface="self" />);

    expect(screen.getByTestId("pending-upload-error")).toHaveTextContent("上传超时，请重试");
    fireEvent.click(screen.getByTestId("pending-upload-retry"));
    expect(actionMocks.retryPendingAttachmentUpload).toHaveBeenCalledWith("msg-up-1");
  });

  it("shows uploading spinner and failed retry dot in MessageStatusDot", () => {
    usePendingAttachmentUploadStore.getState().register(makeEntry());
    const { rerender } = render(<MessageStatusDot messageId="msg-up-1" />);
    expect(screen.getByTestId("msg-status-uploading")).toBeTruthy();

    usePendingAttachmentUploadStore
      .getState()
      .setUploadStatus("msg-up-1", "failed", "timeout");
    rerender(<MessageStatusDot messageId="msg-up-1" />);
    fireEvent.click(screen.getByTestId("msg-status-failed"));
    expect(actionMocks.retryPendingAttachmentUpload).toHaveBeenCalledWith("msg-up-1");
  });
});
