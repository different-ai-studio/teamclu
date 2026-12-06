import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import {
  flushPendingSessionRevisionsForTests,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";
import { useSessionStore } from "@/stores/session-store";
import { useCurrentTeamStore } from "@/stores/current-team";
import { usePendingPermissionsQueue } from "../use-pending-permissions-queue";

const SID = "sess-1";
const ACTOR = "agent-1";

function store() {
  return useV2StreamingStore.getState();
}

function step(fn: () => void) {
  act(() => {
    fn();
    flushPendingSessionRevisionsForTests();
  });
}

describe("usePendingPermissionsQueue", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: [{ id: SID, messages: [] }] as never, pendingPermissions: [] });
    useCurrentTeamStore.setState({ currentMember: null });
    step(() => store().clearSession(SID));
  });

  // ComposerStack — and every agent strip under it — re-rendered on each frame
  // of a reply while this hook subscribed to the session revision, and once
  // more because the dismissed-ids filter always returned a fresh array.
  it("does not re-render on text deltas", () => {
    step(() => store().appendOutput(SID, ACTOR, "first"));
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return usePendingPermissionsQueue(SID);
    });
    const before = renders;
    for (let i = 0; i < 20; i++) step(() => store().appendOutput(SID, ACTOR, ` more ${i}`));
    expect(renders).toBe(before);
  });

  it("surfaces a permission request and drops it once cleared", () => {
    step(() => store().appendOutput(SID, ACTOR, "first"));
    const { result } = renderHook(() => usePendingPermissionsQueue(SID));
    expect(result.current.currentEntry).toBeNull();

    step(() =>
      store().setPermissionRequest(SID, ACTOR, {
        requestId: "r1",
        toolName: "bash",
        description: "ls",
        params: {},
      }),
    );
    expect(result.current.queuedCount).toBe(1);

    step(() => store().clearPermissionRequest(SID, ACTOR, "r1"));
    expect(result.current.queuedCount).toBe(0);
  });

  it("reclassifies an existing approval when the current member loads or changes", () => {
    const currentMember = (id: string) => ({
      id, displayName: "QA member", role: "member", roles: [], joinedAt: null,
    });
    const { result } = renderHook(() => usePendingPermissionsQueue(SID));
    step(() => store().setPermissionRequest(SID, ACTOR, {
      requestId: "approval",
      toolName: "bash",
      description: "pwd",
      params: {},
      requesterActorId: "requester",
    }));
    expect(result.current.currentEntry).toBeNull();
    expect(result.current.waitingRequesterActorId).toBe("requester");

    act(() => useCurrentTeamStore.setState({ currentMember: currentMember("requester") }));
    expect(result.current.currentEntry?.permission.id).toBe("approval");
    expect(result.current.waitingRequesterActorId).toBeNull();

    act(() => useCurrentTeamStore.setState({ currentMember: currentMember("bystander") }));
    expect(result.current.currentEntry).toBeNull();
    expect(result.current.waitingRequesterActorId).toBe("requester");
  });
});
