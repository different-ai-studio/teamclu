import { describe, expect, it } from "vitest";

import { sessionHasUnread } from "../features/sessions/cloud-api";

describe("sessionHasUnread", () => {
  it("prefers the count when the server reports one", () => {
    // Newest message is the reader's own: the old flag said unread, the count says 0.
    expect(sessionHasUnread({ hasUnread: true, unreadCount: 0 })).toBe(false);
    expect(sessionHasUnread({ hasUnread: false, unreadCount: 3 })).toBe(true);
  });

  it("falls back to hasUnread for a server without counts", () => {
    expect(sessionHasUnread({ hasUnread: true })).toBe(true);
    expect(sessionHasUnread({ hasUnread: true, unreadCount: null })).toBe(true);
    expect(sessionHasUnread({})).toBe(false);
  });
});
