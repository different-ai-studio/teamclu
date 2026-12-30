import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSessionStore } from "@/stores/session-store";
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
});
