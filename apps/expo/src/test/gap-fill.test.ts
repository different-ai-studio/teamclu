import { describe, expect, it, vi } from "vitest";

import { fetchPagesUntilOverlap, newestHeldServerMessage } from "../features/sessions/gap-fill";
import type { SessionMessage } from "../features/sessions/session-types";

function msg(id: string, minute: number): SessionMessage {
  return {
    messageId: id,
    sessionId: "s",
    teamId: "t",
    senderActorId: "a",
    kind: "text",
    content: id,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    metadata: null,
    model: "",
    replyToMessageId: "",
    turnId: "",
  } as SessionMessage;
}

describe("fetchPagesUntilOverlap", () => {
  it("does nothing when the newest page already overlaps what is held", async () => {
    const fetchOlder = vi.fn();
    const result = await fetchPagesUntilOverlap({
      firstPage: { items: [msg("m10", 10), msg("m11", 11)], nextCursor: "c1" },
      held: msg("m10", 10),
      fetchOlder,
    });
    expect(result.items).toEqual([]);
    expect(fetchOlder).not.toHaveBeenCalled();
  });

  it("walks back until a page overlaps the held transcript", async () => {
    const fetchOlder = vi
      .fn()
      .mockResolvedValueOnce({ items: [msg("m20", 20), msg("m21", 21)], nextCursor: "c2" })
      .mockResolvedValueOnce({ items: [msg("m4", 4), msg("m5", 5)], nextCursor: "c3" });
    const result = await fetchPagesUntilOverlap({
      firstPage: { items: [msg("m30", 30)], nextCursor: "c1" },
      held: msg("m5", 5),
      fetchOlder,
    });
    expect(fetchOlder.mock.calls.map((c) => c[0])).toEqual(["c1", "c2"]);
    expect(result.items.map((m) => m.messageId)).toEqual(["m20", "m21", "m4", "m5"]);
    expect(result.nextCursor).toBe("c3");
  });

  it("stops at the page cap", async () => {
    let n = 0;
    const fetchOlder = vi.fn(async () => ({ items: [msg(`p${n}`, 100 - n++)], nextCursor: `c${n + 1}` }));
    const result = await fetchPagesUntilOverlap({
      firstPage: { items: [msg("top", 200)], nextCursor: "c1" },
      held: msg("old", 1),
      fetchOlder,
      maxPages: 3,
    });
    expect(fetchOlder).toHaveBeenCalledTimes(3);
    expect(result.pagesFetched).toBe(3);
  });

  it("ignores unsent optimistic rows when finding the newest held message", () => {
    const held = newestHeldServerMessage([msg("server", 5), msg("optimistic", 50)], (id) => id === "optimistic");
    expect(held?.messageId).toBe("server");
  });
});
