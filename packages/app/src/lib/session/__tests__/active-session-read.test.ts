import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const markSessionViewed = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/stores/session-list-store", () => ({
  useSessionListStore: {
    getState: () => ({
      markSessionViewed,
    }),
  },
}));

const selectionState = vi.hoisted(() => ({
  activeSessionId: null as string | null,
  viewingArchivedSessionId: null as string | null,
}));

vi.mock("@/stores/session-selection-store", () => ({
  useSessionSelectionStore: {
    getState: () => selectionState,
  },
}));

import { MessageKind } from "@/lib/proto/teamclu_pb";
import {
  isSessionActivelyViewed,
  lastReadMessageIdForLiveMessage,
  resetActiveSessionReadForTests,
  scheduleMarkActiveSessionRead,
  shouldMarkSessionUnread,
} from "@/lib/session/active-session-read";

const MARK_ACTIVE_SESSION_READ_MS = 300;

describe("active-session-read", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetActiveSessionReadForTests();
    markSessionViewed.mockClear();
    selectionState.activeSessionId = null;
    selectionState.viewingArchivedSessionId = null;
  });

  afterEach(() => {
    resetActiveSessionReadForTests();
    vi.useRealTimers();
  });

  it("isSessionActivelyViewed is false when session is not active", () => {
    selectionState.activeSessionId = "other";
    expect(isSessionActivelyViewed("s1")).toBe(false);
    expect(shouldMarkSessionUnread("s1")).toBe(true);
  });

  it("isSessionActivelyViewed is false when viewing archived overlay", () => {
    selectionState.activeSessionId = "s1";
    selectionState.viewingArchivedSessionId = "s1";
    expect(isSessionActivelyViewed("s1")).toBe(false);
  });

  it("scheduleMarkActiveSessionRead debounces mark-viewed without optimistic clear", () => {
    selectionState.activeSessionId = "s1";
    scheduleMarkActiveSessionRead("s1", "msg-1");
    expect(markSessionViewed).not.toHaveBeenCalled();

    vi.advanceTimersByTime(MARK_ACTIVE_SESSION_READ_MS);
    expect(markSessionViewed).toHaveBeenCalledWith("s1", "msg-1");
  });

  it("coalesces burst mark-read into one API call with latest message id", () => {
    selectionState.activeSessionId = "s1";
    scheduleMarkActiveSessionRead("s1", "msg-1");
    vi.advanceTimersByTime(100);
    scheduleMarkActiveSessionRead("s1", "msg-2");

    vi.advanceTimersByTime(MARK_ACTIVE_SESSION_READ_MS);
    expect(markSessionViewed).toHaveBeenCalledOnce();
    expect(markSessionViewed).toHaveBeenCalledWith("s1", "msg-2");
  });

  it("still marks read after debounce when user switched away mid-window", () => {
    selectionState.activeSessionId = "s1";
    scheduleMarkActiveSessionRead("s1", "msg-1");
    selectionState.activeSessionId = "s2";
    vi.advanceTimersByTime(MARK_ACTIVE_SESSION_READ_MS);
    expect(markSessionViewed).toHaveBeenCalledWith("s1", "msg-1");
  });

  it("no-ops when session is not actively viewed", () => {
    scheduleMarkActiveSessionRead("s1", "msg-1");
    vi.advanceTimersByTime(MARK_ACTIVE_SESSION_READ_MS);
    expect(markSessionViewed).not.toHaveBeenCalled();
  });

  it("omits live AGENT_REPLY ids and keeps persisted text ids", () => {
    expect(lastReadMessageIdForLiveMessage(MessageKind.AGENT_REPLY, "live-reply")).toBeNull();
    expect(lastReadMessageIdForLiveMessage(MessageKind.TEXT, "msg-1")).toBe("msg-1");
    expect(lastReadMessageIdForLiveMessage(MessageKind.TEXT, "")).toBeNull();
  });

  it("runs afterMarkRead once mark-viewed completes", async () => {
    selectionState.activeSessionId = "s1";
    const afterMarkRead = vi.fn();
    scheduleMarkActiveSessionRead("s1", "msg-1", { afterMarkRead });
    vi.advanceTimersByTime(MARK_ACTIVE_SESSION_READ_MS);
    await Promise.resolve();
    expect(markSessionViewed).toHaveBeenCalledWith("s1", "msg-1");
    expect(afterMarkRead).toHaveBeenCalledOnce();
  });
});
