import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentStatus, RuntimeInfoSchema } from "@/lib/proto/amux_pb";
import { useActorPresenceStore } from "@/stores/actor-presence-store";
import { useRuntimeStateStore } from "@/stores/runtime-state-store";
import { useSessionStore } from "@/stores/session-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";
import { useSessionListActivityMap } from "@/hooks/use-session-list-activity-map";

describe("useSessionListActivityMap", () => {
  beforeEach(() => {
    useSessionStore.setState({
      sessions: [{ id: "sess-a", title: "A", messages: [], updatedAt: new Date(), createdAt: new Date() }],
      activeSessionId: "sess-a",
      pendingQuestions: [],
      pendingQuestionIdsBySession: {},
      sessionStatuses: {},
    });
    useRuntimeStateStore.getState().clear();
    useActorPresenceStore.getState().clear();
    useV2StreamingStore.setState({
      byKey: {},
      archived: [],
      revisionBySession: {},
      persistedPlansBySession: {},
      interruptedFlushPending: {},
    });
  });

  it("surfaces a pending question on the session list and clears it afterwards", () => {
    const { result } = renderHook(() => useSessionListActivityMap("sess-a"));
    expect(result.current.get("sess-a")).toBeUndefined();

    act(() => {
      useSessionStore.setState({ pendingQuestionIdsBySession: { "sess-a": ["tc-1"] } });
    });
    expect(result.current.get("sess-a")).toEqual(
      expect.objectContaining({ state: "waiting", kind: "question", count: 1 }),
    );

    act(() => {
      useSessionStore.setState({ pendingQuestionIdsBySession: {} });
    });
    expect(result.current.get("sess-a")).toBeUndefined();
  });

  it("tracks background daemon ACTIVE state and drops it when daemon goes offline or idle", () => {
    const { result } = renderHook(() => useSessionListActivityMap("sess-a"));

    act(() => {
      useActorPresenceStore.getState().upsert("agent-1", {
        online: true,
        displayName: "Builder",
        lastUpdated: Date.now(),
      });
      useRuntimeStateStore.getState().upsert(
        "agent-1::sess-bg",
        "agent-1",
        create(RuntimeInfoSchema, {
          runtimeId: "sess-bg",
          status: AgentStatus.ACTIVE,
        }),
      );
    });

    expect(result.current.get("sess-bg")).toEqual(
      expect.objectContaining({
        state: "running",
        kind: "streaming",
        phase: "working",
        actorIds: ["agent-1"],
      }),
    );

    act(() => {
      useActorPresenceStore.getState().upsert("agent-1", {
        online: false,
        displayName: "Builder",
        lastUpdated: Date.now(),
      });
    });

    expect(result.current.get("sess-bg")).toBeUndefined();
  });

  it("reflects v2 streaming tool phase without re-rendering on text delta churn", () => {
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useSessionListActivityMap("sess-a");
    });

    act(() => {
      useV2StreamingStore.getState().appendOutput("sess-a", "agent-1", "Hello");
    });
    expect(result.current.get("sess-a")).toEqual(
      expect.objectContaining({ state: "running", phase: "responding", actorIds: ["agent-1"] }),
    );
    const rendersAfterFirstDelta = renderCount;

    // Subsequent text deltas must not trigger re-renders of the session list.
    act(() => {
      useV2StreamingStore.getState().appendOutput("sess-a", "agent-1", " world");
      useV2StreamingStore.getState().appendOutput("sess-a", "agent-1", "!!!");
    });
    expect(renderCount).toBe(rendersAfterFirstDelta);

    act(() => {
      useV2StreamingStore.getState().pushToolUse("sess-a", "agent-1", {
        toolId: "tc-1",
        toolName: "bash",
        description: "run tests",
        params: {},
      });
    });
    expect(result.current.get("sess-a")).toEqual(
      expect.objectContaining({ state: "running", phase: "tool", toolName: "Bash" }),
    );
  });

  it("clears a finalized stream immediately when runtime reports IDLE without waiting for sweep", () => {
    const { result } = renderHook(() => useSessionListActivityMap("sess-a"));

    act(() => {
      useV2StreamingStore.getState().appendOutput("sess-a", "agent-1", "Draft");
      useV2StreamingStore.getState().finalize("sess-a", "agent-1", "Final");
    });
    expect(result.current.get("sess-a")).toEqual(
      expect.objectContaining({ state: "running", phase: "responding" }),
    );

    // Runtime jumps directly from absent -> IDLE (statusChangedAt > lastUpdate).
    const prevNow = Date.now;
    Date.now = () => prevNow() + 50;
    try {
      act(() => {
        useRuntimeStateStore.getState().upsert(
          "agent-1::sess-a",
          "agent-1",
          create(RuntimeInfoSchema, { runtimeId: "sess-a", status: AgentStatus.IDLE }),
        );
      });
    } finally {
      Date.now = prevNow;
    }

    expect(result.current.get("sess-a")).toBeUndefined();
  });
});
