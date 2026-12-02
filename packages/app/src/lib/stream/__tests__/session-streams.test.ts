import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import {
  flushPendingSessionRevisionsForTests,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";
import {
  interruptibleStreamsInDockOrder,
  useLiveStreamEntry,
  useSessionStreams,
} from "../session-streams";
import type { AgentStreamEntry } from "@/stores/v2-streaming-store";

const SID = "sess-1";
const ACTOR = "agent-1";

function store() {
  return useV2StreamingStore.getState();
}

function delta(text: string) {
  act(() => {
    store().appendOutput(SID, ACTOR, text);
    flushPendingSessionRevisionsForTests();
  });
}

describe("useSessionStreams", () => {
  beforeEach(() => {
    act(() => {
      store().clearSession(SID);
      flushPendingSessionRevisionsForTests();
    });
  });

  // ChatPanel and SessionChatColumn derive the dock's agent list, the plan and
  // the permission queue from this. Subscribing them to the session revision
  // re-rendered the whole column and composer on every frame of a reply.
  it("does not re-render on text deltas", () => {
    delta("first");
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useSessionStreams(SID);
    });
    const before = renders;
    for (let i = 0; i < 20; i++) delta(` more ${i}`);
    expect(renders).toBe(before);
    expect(result.current.map((e) => e.actorId)).toEqual([ACTOR]);
  });

  it("does not re-render when a second agent's token overtakes lastUpdate", () => {
    act(() => {
      store().appendOutput(SID, ACTOR, "first");
      store().appendOutput(SID, "agent-2", "second");
      flushPendingSessionRevisionsForTests();
    });
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useSessionStreams(SID);
    });
    const before = renders;
    const order = result.current.map((entry) => entry.actorId);
    act(() => {
      store().appendOutput(SID, ACTOR, " later");
      flushPendingSessionRevisionsForTests();
    });
    expect(renders).toBe(before);
    expect(result.current.map((entry) => entry.actorId)).toEqual(order);
  });

  it("re-renders when the plan, a permission or liveness changes", () => {
    delta("first");
    const { result } = renderHook(() => useSessionStreams(SID));

    act(() => {
      store().setPlan(SID, ACTOR, [{ content: "step", status: "pending", priority: "medium" }]);
      flushPendingSessionRevisionsForTests();
    });
    expect(result.current[0]?.planEntries).toHaveLength(1);

    act(() => {
      store().setPermissionRequest(SID, ACTOR, {
        requestId: "r1",
        toolName: "bash",
        description: "",
        params: {},
      });
      flushPendingSessionRevisionsForTests();
    });
    expect(Object.keys(result.current[0]?.pendingPermissionsByRequestId ?? {})).toEqual(["r1"]);

    act(() => {
      store().finalize(SID, ACTOR);
      flushPendingSessionRevisionsForTests();
    });
    expect(result.current.some((e) => e.actorId === ACTOR && e.active)).toBe(false);
  });

  it("orders the live dock by stream start, not lastUpdate", () => {
    const row = (
      actorId: string,
      streamId: string,
      lastUpdate: number,
    ): AgentStreamEntry => ({
      sessionId: SID,
      actorId,
      outputText: "",
      thinkingText: "",
      parts: [],
      toolCalls: [],
      planEntries: [],
      pendingPermissionsByRequestId: {},
      errorMessage: null,
      errorDetails: null,
      lastUpdate,
      active: true,
      turnPhase: "streaming",
      streamId,
    });
    const ordered = interruptibleStreamsInDockOrder([
      row("b", `${SID}::b::stream-2`, 1),
      row("a", `${SID}::a::stream-1`, 50),
      { ...row("a-closed", `${SID}::a-closed::stream-0`, 99), turnPhase: "closed", active: false },
    ]);
    expect(ordered.map((entry) => entry.actorId)).toEqual(["a", "b"]);
  });

  it("returns nothing without a session", () => {
    const { result } = renderHook(() => useSessionStreams(null));
    expect(result.current).toEqual([]);
  });
});

describe("useLiveStreamEntry", () => {
  it("follows each delta of one actor's entry", () => {
    act(() => store().clearSession(SID));
    const { result } = renderHook(() => useLiveStreamEntry(SID, ACTOR));
    expect(result.current).toBeUndefined();
    delta("ab");
    delta("cd");
    expect(result.current?.outputText).toBe("abcd");
  });
});
