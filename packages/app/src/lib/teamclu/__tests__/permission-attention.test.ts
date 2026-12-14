import { beforeEach, describe, expect, it, vi } from "vitest";

const focused = vi.hoisted(() => vi.fn(async () => false));
const request = vi.hoisted(() => vi.fn(async () => {}));
const clear = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/ui/notification-service", () => ({
  notificationService: {
    windowIsFocused: focused,
    requestApprovalAttention: request,
    clearApprovalAttention: clear,
  },
}));

import {
  resetPermissionAttentionForTests,
  syncPermissionAttention,
} from "@/lib/teamclu/permission-attention";
import {
  flushPendingSessionRevisionsForTests,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";

describe("syncPermissionAttention", () => {
  beforeEach(() => {
    flushPendingSessionRevisionsForTests();
    useV2StreamingStore.setState({
      byKey: {},
      archived: [],
      revisionBySession: {},
    });
    focused.mockReset();
    focused.mockResolvedValue(false);
    request.mockClear();
    clear.mockClear();
    resetPermissionAttentionForTests();
  });

  it("asks for attention once while an approval is waiting and the window is unfocused", async () => {
    useV2StreamingStore.getState().setPermissionRequest("s1", "a1", {
      requestId: "perm-1",
      toolName: "bash",
      description: "ps",
      params: {},
    });

    await syncPermissionAttention();
    expect(request).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();

    await syncPermissionAttention();
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not ask while the window is in front", async () => {
    focused.mockResolvedValue(true);
    useV2StreamingStore.getState().setPermissionRequest("s1", "a1", {
      requestId: "perm-1",
      toolName: "bash",
      description: "ps",
      params: {},
    });

    await syncPermissionAttention();
    expect(request).not.toHaveBeenCalled();
  });

  it("stops the flash after the last approval is gone", async () => {
    useV2StreamingStore.getState().setPermissionRequest("s1", "a1", {
      requestId: "perm-1",
      toolName: "bash",
      description: "ps",
      params: {},
    });
    await syncPermissionAttention();

    useV2StreamingStore.getState().clearPermissionRequest("s1", "a1", "perm-1");
    await syncPermissionAttention();
    expect(clear).toHaveBeenCalledOnce();
  });
});
