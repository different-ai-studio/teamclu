import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(storage.get(key) ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      storage.set(key, value);
      return Promise.resolve();
    }),
  },
}));

import {
  clearSplitSession,
  getSplitSelectionSnapshot,
  lastSplitSessionKey,
  loadLastSplitSessionId,
  pickRestoredSessionId,
  selectSplitSession,
  subscribeSplitSelection,
} from "../features/navigation/split-layout-store";

describe("split-layout-store", () => {
  beforeEach(() => {
    storage.clear();
    clearSplitSession();
  });

  it("picks the stored session when still present, else falls back to the first session", () => {
    const sessions = [{ sessionId: "s-1" }, { sessionId: "s-2" }, { sessionId: "s-3" }];
    expect(pickRestoredSessionId(sessions, "s-2")).toBe("s-2");
    expect(pickRestoredSessionId(sessions, "s-deleted")).toBe("s-1");
    expect(pickRestoredSessionId(sessions, null)).toBe("s-1");
    expect(pickRestoredSessionId([], "s-2")).toBeNull();
  });

  it("updates subscribers and persists the last selected session per team", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSplitSelection(listener);

    selectSplitSession("team-a", "sess-9", "msg-42");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSplitSelectionSnapshot()).toEqual({
      teamId: "team-a",
      sessionId: "sess-9",
      focusMessageId: "msg-42",
    });
    expect(storage.get(lastSplitSessionKey("team-a"))).toBe("sess-9");
    expect(await loadLastSplitSessionId("team-a")).toBe("sess-9");

    // Re-selecting the same state is a no-op.
    selectSplitSession("team-a", "sess-9", "msg-42");
    expect(listener).toHaveBeenCalledTimes(1);

    // Scoped clear only clears when the team matches.
    clearSplitSession("team-b");
    expect(getSplitSelectionSnapshot().sessionId).toBe("sess-9");

    clearSplitSession("team-a");
    expect(getSplitSelectionSnapshot()).toEqual({
      teamId: null,
      sessionId: null,
      focusMessageId: null,
    });
    unsubscribe();
  });
});
