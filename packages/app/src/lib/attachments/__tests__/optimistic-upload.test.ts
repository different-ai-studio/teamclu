import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  uploadAttachment: vi.fn(),
  listParticipants: vi.fn(),
  resolveSessionWorkspaceHintForRuntimeStart: vi.fn(),
  enqueue: vi.fn(),
  ensureSessionLiveSubscribed: vi.fn(),
  notePendingAgentReplyTo: vi.fn(),
  bumpSessionListLastMessage: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/backend", () => ({
  getBackend: () => ({
    attachments: {
      uploadAttachment: (...args: unknown[]) => mocks.uploadAttachment(...args),
    },
    sessionMembers: {
      listParticipants: (...args: unknown[]) => mocks.listParticipants(...args),
    },
  }),
}));

vi.mock("@/lib/attachments/image-compress", () => ({
  compressImageForUpload: async (file: File) => file,
}));

vi.mock("@/lib/teamclu/resolve-runtime-start-workspace", () => ({
  resolveSessionWorkspaceHintForRuntimeStart: (...args: unknown[]) =>
    mocks.resolveSessionWorkspaceHintForRuntimeStart(...args),
}));

vi.mock("@/stores/outbox-store", () => ({
  useOutboxStore: {
    getState: () => ({
      enqueue: (...args: unknown[]) => mocks.enqueue(...args),
    }),
  },
}));

vi.mock("@/lib/session/session-live-subscriptions", () => ({
  ensureSessionLiveSubscribed: (...args: unknown[]) =>
    mocks.ensureSessionLiveSubscribed(...args),
}));

vi.mock("@/lib/messages/pending-agent-reply-to", () => ({
  notePendingAgentReplyTo: (...args: unknown[]) =>
    mocks.notePendingAgentReplyTo(...args),
}));

vi.mock("@/lib/session/session-list-preview", () => ({
  bumpSessionListLastMessage: (...args: unknown[]) =>
    mocks.bumpSessionListLastMessage(...args),
}));

vi.mock("@/lib/daemon/local-daemon-identity", () => ({
  getKnownLocalDaemonActorId: () => "local-daemon-1",
}));

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

import {
  uploadAttachmentsWithConcurrency,
  type UploadedAttachment,
} from "@/lib/attachments/attachment-upload";
import {
  cancelPendingAttachmentUpload,
  retryPendingAttachmentUpload,
  startOptimisticAttachmentSend,
} from "@/lib/attachments/optimistic-upload";
import { useComposerDraftStore } from "@/stores/composer-draft-store";
import { usePendingAttachmentUploadStore } from "@/stores/pending-attachment-upload-store";
import { useSessionMessageStore } from "@/stores/session-message-store";

function makeFile(name: string, size: number, type = "application/octet-stream"): File {
  return new File([new Uint8Array(size)], name, { type });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("uploadAttachmentsWithConcurrency", () => {
  it("caps in-flight uploads to the requested concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 6 }, (_, i) => ({
      id: `t-${i}`,
      file: makeFile(`f-${i}.bin`, 10),
    }));

    const out = await uploadAttachmentsWithConcurrency(
      tasks,
      {
        teamId: "team-1",
        sessionId: "sess-1",
        concurrency: 2,
        uploader: async (file) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
          return {
            attachmentId: file.name,
            fileName: file.name,
            signedUrl: `https://cdn.example.test/${file.name}`,
            mimeType: file.type,
            size: file.size,
          };
        },
      },
    );

    expect(peak).toBe(2);
    expect(out.results.size).toBe(6);
    expect(out.failures.size).toBe(0);
    expect(out.cancelled).toBe(false);
  });

  it("preserves already-uploaded tasks and skips re-uploading them", async () => {
    const uploadedExisting: UploadedAttachment = {
      attachmentId: "existing-1",
      fileName: "already.pdf",
      signedUrl: "https://cdn.example.test/already.pdf",
      mimeType: "application/pdf",
      size: 100,
    };
    const uploader = vi.fn(async (file: File): Promise<UploadedAttachment> => ({
      attachmentId: "new-2",
      fileName: file.name,
      signedUrl: `https://cdn.example.test/${file.name}`,
      mimeType: file.type,
      size: file.size,
    }));

    const out = await uploadAttachmentsWithConcurrency(
      [
        { id: "a", file: makeFile("already.pdf", 100), existing: uploadedExisting },
        { id: "b", file: makeFile("second.pdf", 200) },
      ],
      { teamId: "team-1", sessionId: "sess-1", uploader },
    );

    expect(uploader).toHaveBeenCalledTimes(1);
    expect(out.results.get("a")).toEqual(uploadedExisting);
    expect(out.results.get("b")?.fileName).toBe("second.pdf");
  });
});

describe("optimistic attachment send flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listParticipants.mockResolvedValue([]);
    mocks.resolveSessionWorkspaceHintForRuntimeStart.mockResolvedValue("ws-warmed");
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.ensureSessionLiveSubscribed.mockResolvedValue(undefined);
    useSessionMessageStore.setState({ messages: {} });
    usePendingAttachmentUploadStore.setState({ byMessageId: {} });
    useComposerDraftStore.getState().clearAll();
  });

  afterEach(() => {
    usePendingAttachmentUploadStore.setState({ byMessageId: {} });
  });

  it("appends the optimistic bubble immediately before upload finishes, streams progress, then finalizes and enqueues", async () => {
    const uploadGate = deferred<UploadedAttachment>();
    let capturedOnProgress: ((p: { loaded: number; total: number; percent?: number }) => void) | undefined;

    mocks.uploadAttachment.mockImplementationOnce(
      async (input: { file: File; onProgress?: (p: { loaded: number; total: number; percent?: number }) => void }) => {
        capturedOnProgress = input.onProgress;
        return uploadGate.promise;
      },
    );

    const videoFile = makeFile("demo.mp4", 10_000, "video/mp4");
    startOptimisticAttachmentSend({
      messageId: "msg-att-1",
      sessionId: "sess-1",
      teamId: "team-1",
      senderActorId: "member-1",
      baseParts: ["[Mentioned agents: Bot]", "看看这个视频"],
      cloudFiles: [videoFile],
      localFiles: [],
      existingAttachmentUrls: [],
      mentionActorIds: ["agent-1"],
      displayMentionActorIds: ["agent-1"],
      agentRuntimeIdsForSend: ["agent-1"],
      model: "claude-sonnet",
      outgoingMetadataBase: { mention_actor_ids: ["agent-1"] },
      createdAt: BigInt(1700000000),
      draftTextSnapshot: "看看这个视频",
      originalFilesSnapshot: [{ kind: "cloud", file: videoFile }],
      clearComposerOnSend: true,
    });

    // Bubble MUST already exist synchronously before upload finishes.
    const optimisticMessages = useSessionMessageStore.getState().messages["sess-1"] ?? [];
    expect(optimisticMessages).toHaveLength(1);
    expect(optimisticMessages[0]?.messageId).toBe("msg-att-1");
    expect(optimisticMessages[0]?.content).toContain("看看这个视频");
    expect(mocks.enqueue).not.toHaveBeenCalled();

    // Pending upload store tracks live progress.
    await vi.waitFor(() => {
      expect(capturedOnProgress).toBeDefined();
    });
    capturedOnProgress?.({ loaded: 4_500, total: 10_000, percent: 45 });

    const inFlight = usePendingAttachmentUploadStore.getState().byMessageId["msg-att-1"];
    expect(inFlight?.status).toBe("uploading");
    expect(inFlight?.items[0]?.percent).toBe(45);

    // Resolve upload → bubble updated in-place, pending entry cleared, outbox enqueued with warmed workspace hint.
    const signedUrl = "https://storage.example.test/storage/v1/object/public/attachments/team-1/sess-1/a1/demo.mp4";
    uploadGate.resolve({
      attachmentId: "a1",
      fileName: "demo.mp4",
      signedUrl,
      mimeType: "video/mp4",
      size: 10_000,
    });

    await vi.waitFor(() => {
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    });

    expect(usePendingAttachmentUploadStore.getState().byMessageId["msg-att-1"]).toBeUndefined();
    const finalMessages = useSessionMessageStore.getState().messages["sess-1"] ?? [];
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.content).toContain(`[Attachment: demo.mp4] (url: ${signedUrl})`);
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "msg-att-1",
        attachmentUrls: [signedUrl],
        workspaceIdHint: "ws-warmed",
      }),
    );
    expect(mocks.notePendingAgentReplyTo).toHaveBeenCalledWith("sess-1", ["agent-1"], "msg-att-1");
  });

  it("keeps the bubble on failure and retries only the failed file without re-uploading succeeded files", async () => {
    const fileA = makeFile("a.txt", 10, "text/plain");
    const fileB = makeFile("b.txt", 20, "text/plain");

    mocks.uploadAttachment.mockImplementation(async (input: { file: File }) => {
      if (input.file.name === "a.txt") {
        return {
          attachmentId: "att-a",
          fileName: "a.txt",
          signedUrl: "https://storage.example.test/storage/v1/object/public/attachments/t/s/a/a.txt",
          mimeType: "text/plain",
          size: 10,
        };
      }
      throw new Error("Upload timed out.");
    });

    startOptimisticAttachmentSend({
      messageId: "msg-retry-1",
      sessionId: "sess-1",
      teamId: "team-1",
      senderActorId: "member-1",
      baseParts: ["两个文件"],
      cloudFiles: [fileA, fileB],
      localFiles: [],
      existingAttachmentUrls: [],
      mentionActorIds: [],
      displayMentionActorIds: [],
      agentRuntimeIdsForSend: [],
      model: "",
      outgoingMetadataBase: { mention_actor_ids: [] },
      createdAt: BigInt(1700000001),
      draftTextSnapshot: "两个文件",
      originalFilesSnapshot: [
        { kind: "cloud", file: fileA },
        { kind: "cloud", file: fileB },
      ],
      clearComposerOnSend: true,
    });

    await vi.waitFor(() => {
      expect(
        usePendingAttachmentUploadStore.getState().byMessageId["msg-retry-1"]?.status,
      ).toBe("failed");
    });

    const failedEntry = usePendingAttachmentUploadStore.getState().byMessageId["msg-retry-1"]!;
    expect(failedEntry.items[0]?.status).toBe("uploaded");
    expect(failedEntry.items[1]?.status).toBe("failed");
    expect(mocks.enqueue).not.toHaveBeenCalled();

    // Now make fileB succeed and trigger retry.
    mocks.uploadAttachment.mockClear();
    mocks.uploadAttachment.mockResolvedValueOnce({
      attachmentId: "att-b",
      fileName: "b.txt",
      signedUrl: "https://storage.example.test/storage/v1/object/public/attachments/t/s/b/b.txt",
      mimeType: "text/plain",
      size: 20,
    });

    retryPendingAttachmentUpload("msg-retry-1");

    await vi.waitFor(() => {
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    });
    // Only fileB was re-uploaded; fileA was reused!
    expect(mocks.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(mocks.uploadAttachment.mock.calls[0]?.[0]?.file?.name).toBe("b.txt");
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentUrls: [
          "https://storage.example.test/storage/v1/object/public/attachments/t/s/a/a.txt",
          "https://storage.example.test/storage/v1/object/public/attachments/t/s/b/b.txt",
        ],
      }),
    );
  });

  it("cancels an in-flight upload, aborts its signal, removes the bubble, and restores draft if composer is empty", async () => {
    let capturedSignal: AbortSignal | undefined;
    mocks.uploadAttachment.mockImplementationOnce(
      async (input: { signal?: AbortSignal }) => {
        capturedSignal = input.signal;
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => {
            const err = new Error("Upload cancelled");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    );

    const file = makeFile("huge.mp4", 50_000, "video/mp4");
    startOptimisticAttachmentSend({
      messageId: "msg-cancel-1",
      sessionId: "sess-1",
      teamId: "team-1",
      senderActorId: "member-1",
      baseParts: ["发个视频"],
      cloudFiles: [file],
      localFiles: [],
      existingAttachmentUrls: [],
      mentionActorIds: [],
      displayMentionActorIds: [],
      agentRuntimeIdsForSend: [],
      model: "",
      outgoingMetadataBase: { mention_actor_ids: [] },
      createdAt: BigInt(1700000002),
      draftTextSnapshot: "发个视频",
      originalFilesSnapshot: [{ kind: "cloud", file }],
      clearComposerOnSend: true,
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });

    cancelPendingAttachmentUpload("msg-cancel-1");

    expect(capturedSignal?.aborted).toBe(true);
    expect(usePendingAttachmentUploadStore.getState().byMessageId["msg-cancel-1"]).toBeUndefined();
    expect(useSessionMessageStore.getState().messages["sess-1"] ?? []).toHaveLength(0);
    expect(useComposerDraftStore.getState().text("sess-1")).toBe("发个视频");
    expect(useComposerDraftStore.getState().files("sess-1")).toHaveLength(1);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("does not overwrite a newly typed composer draft when cancelling an earlier upload", async () => {
    mocks.uploadAttachment.mockImplementationOnce(
      async (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => {
            const err = new Error("Upload cancelled");
            err.name = "AbortError";
            reject(err);
          });
        }),
    );

    const file = makeFile("slow.mp4", 50_000, "video/mp4");
    startOptimisticAttachmentSend({
      messageId: "msg-cancel-2",
      sessionId: "sess-1",
      teamId: "team-1",
      senderActorId: "member-1",
      baseParts: ["旧消息"],
      cloudFiles: [file],
      localFiles: [],
      existingAttachmentUrls: [],
      mentionActorIds: [],
      displayMentionActorIds: [],
      agentRuntimeIdsForSend: [],
      model: "",
      outgoingMetadataBase: { mention_actor_ids: [] },
      createdAt: BigInt(1700000003),
      draftTextSnapshot: "旧消息",
      originalFilesSnapshot: [{ kind: "cloud", file }],
      clearComposerOnSend: true,
    });

    // User keeps typing a new message while upload is slow.
    useComposerDraftStore.getState().setText("sess-1", "新消息");
    cancelPendingAttachmentUpload("msg-cancel-2");

    expect(useComposerDraftStore.getState().text("sess-1")).toBe("新消息");
  });
});
