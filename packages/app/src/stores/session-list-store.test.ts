import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionAutoTitlePending,
  markSessionNeedsAutoTitle,
  maybeAutoTitleSessionFromFirstMessage,
  resetSessionAutoTitlePendingForTests,
} from "@/lib/session/session-auto-title";
import { useAuthStore } from "./auth-store";
import { useCurrentTeamStore } from "./current-team";

const mocks = vi.hoisted(() => ({
  listCurrentActorSessionsV2: vi.fn(),
  markCurrentActorSessionViewed: vi.fn(),
  updateSessionTitle: vi.fn(),
  archiveSession: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/backend", () => ({
  getBackend: () => ({
    sessions: {
      listCurrentActorSessionsV2: mocks.listCurrentActorSessionsV2,
      markCurrentActorSessionViewed: mocks.markCurrentActorSessionViewed,
      updateSessionTitle: mocks.updateSessionTitle,
      archiveSession: mocks.archiveSession,
    },
  }),
}));

vi.mock("@/lib/utils", () => ({
  isTauri: () => false,
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError },
}));

vi.mock("@/lib/i18n", () => ({
  default: { t: (key: string) => key },
}));

const sessionRow = (overrides: Partial<{
  id: string;
  title: string;
  last_message_at: string | null;
  created_at: string;
  has_unread: boolean;
}> = {}) => ({
  id: "session-1",
  title: "Session",
  team_id: "team-1",
  mode: "collab",
  idea_id: null,
  last_message_at: "2026-05-17T08:00:00.000Z",
  last_message_preview: "preview",
  created_at: "2026-05-17T07:59:00.000Z",
  updated_at: "2026-05-17T08:00:01.000Z",
  has_unread: false,
  has_mention: false,
  source: "user",
  app_id: null,
  ...overrides,
});

describe("session-list-store", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    // Prefetch hits the other three kinds after every first page; reset + empty
    // default so Once/Implementation from a prior test cannot leak, and soft
    // fetches do not steal Once-queues meant for loadMore.
    mocks.listCurrentActorSessionsV2.mockReset();
    mocks.listCurrentActorSessionsV2.mockResolvedValue({ rows: [], nextCursor: null });
    const { clearAttentionPrefetchCache, useSessionListStore } = await import(
      "./session-list-store"
    );
    clearAttentionPrefetchCache();
    useSessionListStore.setState({
      rows: [],
      loading: false,
      error: null,
      pinnedSessionIds: [],
      highlightedSessionIds: [],
      hasMore: false,
      nextCursor: null,
      listKind: "regular",
      regularHasMore: false,
      regularNextCursor: null,
      channelHasMore: false,
      channelNextCursor: null,
      appHasMore: false,
      appNextCursor: null,
      cronHasMore: false,
      cronNextCursor: null,
      kindLoadedAt: {},
      kindStale: {},
      serverConfirmedTeams: [],
      emptyPageKeptTeams: [],
      scopeTeamId: null,
      loadedTeamId: null,
      attentionBySessionId: {},
    });
    useCurrentTeamStore.setState({
      team: { id: "team-1", name: "Team", slug: "team" },
      teamUserId: null,
    } as never);
    useAuthStore.setState({
      session: { user: { id: "user-1" } },
      loading: false,
      errorMessage: null,
      otpEmail: null,
    } as never);
  });

  it("does not load a team that still belongs to the account just swapped out", async () => {
    // adoptSession (support mode) swaps the user before the team catches up.
    useCurrentTeamStore.setState({ teamUserId: "previous-user" } as never);
    const { useSessionListStore } = await import("./session-list-store");

    await useSessionListStore.getState().loadFirstPage();
    expect(mocks.listCurrentActorSessionsV2).not.toHaveBeenCalled();
    expect(useSessionListStore.getState().loading).toBe(false);

    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({ rows: [] });
    useCurrentTeamStore.setState({
      team: { id: "team-2", name: "Customer", slug: "customer" },
      teamUserId: "user-1",
    } as never);
    await useSessionListStore.getState().loadFirstPage();
    expect(mocks.listCurrentActorSessionsV2).toHaveBeenCalled();
    expect(JSON.stringify(mocks.listCurrentActorSessionsV2.mock.calls[0])).toContain("team-2");
  });

  it("sorts rows by last_message_at desc with nulls first after load", async () => {
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [
        sessionRow({
          id: "empty-old",
          last_message_at: null,
          created_at: "2026-07-21T02:00:00.000Z",
        }),
        sessionRow({
          id: "recent",
          last_message_at: "2026-07-21T10:00:00.000Z",
          created_at: "2026-07-21T09:00:00.000Z",
        }),
        sessionRow({
          id: "older",
          last_message_at: "2026-07-21T09:00:00.000Z",
          created_at: "2026-07-21T08:30:00.000Z",
        }),
      ],
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "empty-old",
      "recent",
      "older",
    ]);
  });

  it("loads the first page from the current actor session RPC", async () => {
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [sessionRow({ has_unread: true })],
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage();

    expect(mocks.listCurrentActorSessionsV2).toHaveBeenCalledWith({
      limit: 50,
      cursor: null,
      teamId: "team-1",
      kind: "regular",
    });
    expect(useSessionListStore.getState().rows[0]).toMatchObject({
      id: "session-1",
      has_unread: true,
    });
  });

  it("prefetches other kinds into attention without swapping list rows", async () => {
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind === "app") {
        return {
          rows: [
            {
              ...sessionRow({ id: "app-hot", has_unread: true }),
              has_mention: true,
              app_id: "app-1",
            },
          ],
        };
      }
      if (input.kind === "cron") {
        return {
          rows: [
            {
              ...sessionRow({ id: "cron-hot", has_unread: true }),
              source: "cron",
            },
          ],
        };
      }
      if (input.kind === "channel") {
        return { rows: [] };
      }
      return { rows: [sessionRow({ id: "regular-1" })] };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    await vi.waitFor(() => {
      const attention = useSessionListStore.getState().attentionBySessionId;
      expect(attention["app-hot"]).toMatchObject({ kind: "app", mention: true });
      expect(attention["cron-hot"]).toMatchObject({ kind: "cron", mention: false });
    });

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["regular-1"]);
    expect(useSessionListStore.getState().listKind).toBe("regular");
  });

  it("skips attention prefetch for kinds already fetched within TTL", async () => {
    const kindCalls: string[] = [];
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      kindCalls.push(input.kind ?? "regular");
      return { rows: [], nextCursor: null };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    await vi.waitFor(() => {
      expect(kindCalls.filter((k) => k !== "regular").length).toBe(3);
    });

    kindCalls.length = 0;
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    await Promise.resolve();
    await Promise.resolve();

    expect(kindCalls).toEqual(["regular"]);
  });

  it("superseded soft prefetch does not burn TTL so later prefetch can land", async () => {
    let releaseApp!: () => void;
    const appGate = new Promise<void>((resolve) => {
      releaseApp = resolve;
    });
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind === "app") {
        await appGate;
        return {
          rows: [
            {
              ...sessionRow({ id: "app-hot", has_unread: true, has_mention: true }),
              app_id: "app-1",
            },
          ],
        };
      }
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      return { rows: [sessionRow({ id: "regular-1" })] };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    // Bump generation while the first app soft-fetch is still gated.
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    releaseApp();

    await vi.waitFor(() => {
      expect(
        useSessionListStore.getState().attentionBySessionId["app-hot"],
      ).toMatchObject({ kind: "app", mention: true });
    });
  });

  it("refreshAfterInbox never switches listKind for a foreign kind", async () => {
    const kindCalls: string[] = [];
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      kindCalls.push(input.kind ?? "regular");
      if (input.kind === "channel") {
        return {
          rows: [
            {
              ...sessionRow({ id: "ch-1", has_unread: true }),
              source: "gateway",
            },
          ],
        };
      }
      return { rows: [sessionRow({ id: "regular-1" })] };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    await vi.waitFor(() => {
      expect(kindCalls.filter((k) => k !== "regular").length).toBe(3);
    });
    kindCalls.length = 0;

    await useSessionListStore.getState().refreshAfterInbox(["channel"]);
    await vi.waitFor(() => {
      expect(
        useSessionListStore.getState().attentionBySessionId["ch-1"],
      ).toMatchObject({ kind: "channel", mention: false });
    });

    expect(useSessionListStore.getState().listKind).toBe("regular");
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "regular-1",
    ]);
    expect(kindCalls).toContain("channel");
    expect(kindCalls).not.toContain("regular");
  });

  it("refreshAfterInbox reloads the visible kind when it was touched", async () => {
    const kindCalls: string[] = [];
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      kindCalls.push(input.kind ?? "regular");
      return { rows: [sessionRow({ id: "regular-1", has_unread: true })] };
    });

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      listKind: "regular",
      scopeTeamId: "team-1",
      loadedTeamId: "team-1",
    });
    await useSessionListStore.getState().refreshAfterInbox(["regular", "app"]);

    expect(kindCalls.filter((k) => k === "regular").length).toBeGreaterThanOrEqual(1);
    expect(useSessionListStore.getState().listKind).toBe("regular");
  });

  it("keeps off-page attention when a first page omits that session", async () => {
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      return {
        rows: [sessionRow({ id: "page-1", has_unread: true })],
        nextCursor: null,
      };
    });

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      attentionBySessionId: {
        "off-page": { kind: "regular", mention: true },
      },
      scopeTeamId: "team-1",
    });
    await useSessionListStore.getState().loadFirstPage(50, "regular");

    const attention = useSessionListStore.getState().attentionBySessionId;
    expect(attention["page-1"]).toMatchObject({ kind: "regular", mention: false });
    expect(attention["off-page"]).toMatchObject({ kind: "regular", mention: true });
  });

  it("suppresses stale page re-add after clearSessionAttention", async () => {
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      return {
        rows: [sessionRow({ id: "session-1", has_unread: true, has_mention: true })],
      };
    });

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "session-1", has_unread: true, has_mention: true })],
      attentionBySessionId: {
        "session-1": { kind: "regular", mention: true },
      },
      scopeTeamId: "team-1",
      listKind: "regular",
    });
    useSessionListStore.getState().clearSessionAttention("session-1");
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toBeUndefined();

    await useSessionListStore.getState().loadFirstPage(50, "regular");
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toBeUndefined();
  });

  it("noteInboxMessage lifts suppress so a new unread can land", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "session-1" })],
      attentionBySessionId: {
        "session-1": { kind: "regular", mention: false },
      },
    });
    useSessionListStore.getState().clearSessionAttention("session-1");
    useSessionListStore.getState().noteInboxMessage({
      sessionId: "session-1",
      kind: "regular",
      mentioned: true,
    });
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toEqual({
      kind: "regular",
      mention: true,
    });
  });

  it("loadMore reconciles attention for the new page without wiping off-page", async () => {
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: {
      kind?: string;
      cursor?: unknown;
    }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      if (input.cursor) {
        return {
          rows: [
            sessionRow({
              id: "page-2-hot",
              has_unread: true,
              has_mention: true,
              last_message_at: "2026-05-17T07:00:00.000Z",
              created_at: "2026-05-17T06:59:00.000Z",
            }),
            sessionRow({
              id: "page-2-read",
              has_unread: false,
              last_message_at: "2026-05-17T06:00:00.000Z",
              created_at: "2026-05-17T05:59:00.000Z",
            }),
          ],
        };
      }
      return {
        rows: [
          sessionRow({
            id: "page-1",
            last_message_at: "2026-05-17T08:00:00.000Z",
            created_at: "2026-05-17T07:59:00.000Z",
          }),
        ],
      };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(1, "regular");
    useSessionListStore.setState({
      attentionBySessionId: {
        ...useSessionListStore.getState().attentionBySessionId,
        "off-page": { kind: "regular", mention: true },
        "page-2-read": { kind: "regular", mention: false },
      },
    });

    await useSessionListStore.getState().loadMore(2);

    const attention = useSessionListStore.getState().attentionBySessionId;
    expect(attention["page-2-hot"]).toMatchObject({ kind: "regular", mention: true });
    expect(attention["page-2-read"]).toBeUndefined();
    expect(attention["off-page"]).toMatchObject({ kind: "regular", mention: true });
  });

  it("bumpLastMessage lights attention when marking unread", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "session-1" })],
      attentionBySessionId: {},
    });
    useSessionListStore.getState().bumpLastMessage("session-1", {
      last_message_preview: "hello",
      last_message_at: "2026-05-17T09:00:00.000Z",
      has_unread: true,
    });
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toEqual({
      kind: "regular",
      mention: false,
    });
  });

  it("clears attention immediately on team switch before the new page arrives", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "team-1-session" })],
      attentionBySessionId: {
        "team-1-hot": { kind: "regular", mention: true },
      },
      scopeTeamId: "team-1",
      serverConfirmedTeams: ["team-1:regular"],
    });
    useCurrentTeamStore.setState({
      team: { id: "team-2", name: "Other", slug: "other" },
    } as never);

    let attentionDuringFetch: Record<string, unknown> = {};
    mocks.listCurrentActorSessionsV2.mockImplementationOnce(async () => {
      attentionDuringFetch = {
        ...useSessionListStore.getState().attentionBySessionId,
      };
      return { rows: [{ ...sessionRow({ id: "team-2-session" }), team_id: "team-2" }] };
    });

    await useSessionListStore.getState().loadFirstPage();

    expect(attentionDuringFetch).toEqual({});
    expect(useSessionListStore.getState().attentionBySessionId).toEqual({});
  });

  it("loads more with the last row composite cursor and dedupes rows", async () => {
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: {
      kind?: string;
      cursor?: unknown;
    }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      if (input.cursor) {
        return {
          rows: [
            sessionRow({
              id: "session-2",
              last_message_at: "2026-05-17T07:00:00.000Z",
              created_at: "2026-05-17T06:59:00.000Z",
            }),
            sessionRow({
              id: "session-3",
              last_message_at: "2026-05-17T06:00:00.000Z",
              created_at: "2026-05-17T05:59:00.000Z",
            }),
          ],
        };
      }
      return {
        rows: [
          sessionRow({
            id: "session-1",
            last_message_at: "2026-05-17T08:00:00.000Z",
            created_at: "2026-05-17T07:59:00.000Z",
          }),
          sessionRow({
            id: "session-2",
            last_message_at: "2026-05-17T07:00:00.000Z",
            created_at: "2026-05-17T06:59:00.000Z",
          }),
        ],
      };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(2);
    await useSessionListStore.getState().loadMore(2);

    expect(mocks.listCurrentActorSessionsV2).toHaveBeenLastCalledWith({
      limit: 2,
      cursor: {
        lastMessageAt: "2026-05-17T07:00:00.000Z",
        createdAt: "2026-05-17T06:59:00.000Z",
        id: "session-2",
      },
      teamId: "team-1",
      kind: "regular",
    });
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "session-1",
      "session-2",
      "session-3",
    ]);
  });

  it("keeps independent cursors for regular and cron sessions", async () => {
    const regularCursor = "regular-page-2";
    const cronCursor = "cron-page-2";
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind === "cron") {
        return {
          rows: [{ ...sessionRow({ id: "cron-1" }), source: "cron" }],
          nextCursor: cronCursor,
        };
      }
      if (input.kind === "regular" || input.kind == null) {
        return {
          rows: [sessionRow({ id: "regular-1" })],
          nextCursor: regularCursor,
        };
      }
      return { rows: [], nextCursor: null };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(50, "regular");
    await useSessionListStore.getState().loadFirstPage(50, "cron");

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "regular-1",
      "cron-1",
    ]);

    await useSessionListStore.getState().loadMore();
    expect(mocks.listCurrentActorSessionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: cronCursor, kind: "cron" }),
    );

    useSessionListStore.getState().setListKind("regular");
    await useSessionListStore.getState().loadMore();
    expect(mocks.listCurrentActorSessionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: regularCursor, kind: "regular" }),
    );
  });

  it("uses the backend next cursor instead of inferring hasMore from row count", async () => {
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [
        sessionRow({
          id: "session-1",
          last_message_at: "2026-05-17T08:00:00.000Z",
          created_at: "2026-05-17T07:59:00.000Z",
        }),
        sessionRow({
          id: "session-2",
          last_message_at: "2026-05-17T07:00:00.000Z",
          created_at: "2026-05-17T06:59:00.000Z",
        }),
      ],
      nextCursor: null,
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage(2);

    expect(useSessionListStore.getState().hasMore).toBe(false);
    expect(useSessionListStore.getState().nextCursor).toBeNull();
  });

  it("marks the current actor session viewed and clears local unread state", async () => {
    mocks.markCurrentActorSessionViewed.mockResolvedValueOnce(undefined);

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ has_unread: true, has_mention: true })],
      attentionBySessionId: {
        "session-1": { kind: "regular", mention: true },
      },
    });

    await useSessionListStore.getState().markSessionViewed("session-1");

    expect(mocks.markCurrentActorSessionViewed).toHaveBeenCalledWith("session-1", null);
    expect(useSessionListStore.getState().rows[0].has_unread).toBe(false);
    expect(useSessionListStore.getState().rows[0].has_mention).toBe(false);
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toBeUndefined();
  });

  it("keeps local attention when mark-viewed fails", async () => {
    mocks.markCurrentActorSessionViewed.mockRejectedValueOnce(new Error("offline"));

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ has_unread: true, has_mention: true })],
      attentionBySessionId: {
        "session-1": { kind: "regular", mention: true },
      },
      error: null,
    });

    await useSessionListStore.getState().markSessionViewed("session-1");

    expect(useSessionListStore.getState().rows[0].has_unread).toBe(true);
    expect(useSessionListStore.getState().rows[0].has_mention).toBe(true);
    expect(useSessionListStore.getState().attentionBySessionId["session-1"]).toEqual({
      kind: "regular",
      mention: true,
    });
    expect(useSessionListStore.getState().error).toBe("offline");
  });

  it("renames a session through the backend and patches the row", async () => {
    mocks.updateSessionTitle.mockResolvedValueOnce(undefined);

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow()] });

    await expect(
      useSessionListStore.getState().updateSessionTitle("session-1", "Renamed"),
    ).resolves.toBe(true);

    expect(mocks.updateSessionTitle).toHaveBeenCalledWith("session-1", "Renamed");
    expect(useSessionListStore.getState().rows[0].title).toBe("Renamed");
  });

  it("locks a manual rename and does not keep a refused title locally", async () => {
    mocks.updateSessionTitle.mockResolvedValueOnce(false);

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow()] });

    await expect(
      useSessionListStore.getState().updateSessionTitle("session-1", "Standup (09:30)", {
        lock: true,
      }),
    ).resolves.toBe(false);

    expect(mocks.updateSessionTitle).toHaveBeenCalledWith("session-1", "Standup (09:30)", {
      lock: true,
    });
    expect(useSessionListStore.getState().rows[0].title).not.toBe("Standup (09:30)");
  });

  it("a manual rename clears the first-message auto-title mark", async () => {
    resetSessionAutoTitlePendingForTests();
    mocks.updateSessionTitle.mockResolvedValueOnce(true);
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "sess-1", title: "Agent (09:30)" })],
    });
    markSessionNeedsAutoTitle("sess-1");

    await useSessionListStore.getState().updateSessionTitle("sess-1", "Standup (09:30)", {
      lock: true,
    });
    const renamed = await maybeAutoTitleSessionFromFirstMessage("sess-1", "今日议程");

    expect(renamed).toBe(false);
    expect(mocks.updateSessionTitle).toHaveBeenCalledTimes(1);
    clearSessionAutoTitlePending("sess-1");
  });

  it("does not send an empty rename", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow()] });

    await expect(
      useSessionListStore.getState().updateSessionTitle("session-1", "   "),
    ).resolves.toBe(false);

    expect(mocks.updateSessionTitle).not.toHaveBeenCalled();
  });

  // This used to assert the opposite — that a locally remembered archived id is
  // dropped from hydrated rows no matter where the row came from. The list RPC
  // only returns rows with `archived_at is null`, so a row arriving from the
  // server is positive evidence that it was un-archived elsewhere: by another
  // device, or by the gateway when a new message lands on the chat. Keeping it
  // hidden would strand a demonstrably live session behind a stale local flag,
  // since the local list only ever grew.
  //
  // The filter still applies to libsql cache rows, which are not evidence of
  // anything — archived sessions sit there until they are soft deleted. That
  // path is unreachable here because these tests mock isTauri() to false.
  it("un-hides a remembered archived id when the server returns it again", async () => {
    localStorage.setItem(
      "teamclu.sessionList.archivedIds",
      JSON.stringify(["session-archived"]),
    );
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [
        sessionRow({ id: "session-archived" }),
        sessionRow({ id: "session-active" }),
      ],
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "session-archived",
      "session-active",
    ]);
    // and the stale id is forgotten, so it cannot hide the session on the next
    // cold boot either.
    expect(
      JSON.parse(localStorage.getItem("teamclu.sessionList.archivedIds") ?? "[]"),
    ).toEqual([]);
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  it("keeps hiding a remembered archived id the server does not return", async () => {
    localStorage.setItem(
      "teamclu.sessionList.archivedIds",
      JSON.stringify(["session-archived"]),
    );
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [sessionRow({ id: "session-active" })],
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "session-active",
    ]);
    expect(
      JSON.parse(localStorage.getItem("teamclu.sessionList.archivedIds") ?? "[]"),
    ).toEqual(["session-archived"]);
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  it("archives a session through the backend and removes the row", async () => {
    mocks.archiveSession.mockResolvedValueOnce(undefined);

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow()] });

    await useSessionListStore.getState().archiveSession("session-1");

    expect(mocks.archiveSession).toHaveBeenCalledWith("session-1", expect.any(String));
    expect(useSessionListStore.getState().rows).toEqual([]);
    expect(
      JSON.parse(localStorage.getItem("teamclu.sessionList.archivedIds") ?? "[]"),
    ).toContain("session-1");
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  it("restores a session by clearing archivedAt and the local hide", async () => {
    mocks.archiveSession.mockResolvedValueOnce(undefined);
    localStorage.setItem(
      "teamclu.sessionList.archivedIds",
      JSON.stringify(["session-1"]),
    );

    const { useSessionListStore } = await import("./session-list-store");
    const restored = await useSessionListStore.getState().unarchiveSession("session-1");

    expect(restored).toBe(true);
    expect(mocks.archiveSession).toHaveBeenCalledWith("session-1", null);
    expect(
      JSON.parse(localStorage.getItem("teamclu.sessionList.archivedIds") ?? "[]"),
    ).toEqual([]);
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  it("keeps the local hide when restore is refused", async () => {
    mocks.archiveSession.mockRejectedValueOnce(new Error("nope"));
    localStorage.setItem(
      "teamclu.sessionList.archivedIds",
      JSON.stringify(["session-1"]),
    );

    const { useSessionListStore } = await import("./session-list-store");
    const restored = await useSessionListStore.getState().unarchiveSession("session-1");

    expect(restored).toBe(false);
    expect(
      JSON.parse(localStorage.getItem("teamclu.sessionList.archivedIds") ?? "[]"),
    ).toEqual(["session-1"]);
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  it("refills one row after archive when the kind still has more", async () => {
    mocks.archiveSession.mockResolvedValueOnce(undefined);
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({
      rows: [sessionRow({ id: "session-refill", last_message_at: "2026-05-16T08:00:00.000Z" })],
      nextCursor: "after-refill",
    });

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "session-1" })],
      listKind: "regular",
      scopeTeamId: "team-1",
      hasMore: true,
      nextCursor: "page-2",
      regularHasMore: true,
      regularNextCursor: "page-2",
    });

    await useSessionListStore.getState().archiveSession("session-1");

    expect(mocks.listCurrentActorSessionsV2).toHaveBeenCalledWith({
      limit: 1,
      cursor: "page-2",
      teamId: "team-1",
      kind: "regular",
    });
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "session-refill",
    ]);
    expect(useSessionListStore.getState().regularNextCursor).toBe("after-refill");
    expect(useSessionListStore.getState().hasMore).toBe(true);
    localStorage.removeItem("teamclu.sessionList.archivedIds");
  });

  // Every visibility gate on GET /v1/sessions fails closed with 200 + an empty
  // list (no actor for the caller, no session_participants row, RLS), so an
  // empty page is not evidence that the user has no sessions until the server
  // has proved it can see them at least once.
  it("keeps rows already on screen when the first server page comes back empty", async () => {
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({ rows: [] });

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow({ id: "cached-1" })] });

    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["cached-1"]);
    expect(useSessionListStore.getState().loading).toBe(false);
    expect(useSessionListStore.getState().hasMore).toBe(false);
    // Not an error — no toast for this path, or the debounced refresh would
    // toast on every tick.
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("empties the list on an empty page once the server has returned rows", async () => {
    let regularCalls = 0;
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      regularCalls += 1;
      if (regularCalls === 1) {
        return { rows: [sessionRow({ id: "session-1" })] };
      }
      return { rows: [] };
    });

    const { useSessionListStore } = await import("./session-list-store");
    await useSessionListStore.getState().loadFirstPage();
    expect(useSessionListStore.getState().serverConfirmedTeams).toContain("team-1:regular");

    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().rows).toEqual([]);
  });

  it("toasts when the list refresh fails", async () => {
    mocks.listCurrentActorSessionsV2.mockRejectedValueOnce(new Error("boom"));

    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [sessionRow({ id: "cached-1" })] });

    await useSessionListStore.getState().loadFirstPage();

    // The rows on screen survive a failed refresh; the toast is what tells the
    // user they may now be stale.
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["cached-1"]);
    expect(useSessionListStore.getState().error).toBe("boom");
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("sessions.list.refreshFailed", {
        id: "session-list-refresh-failed",
        description: "boom",
      }),
    );
  });

  // ── team scoping ────────────────────────────────────────────────────────

  it("drops the previous team's rows before the new team's page arrives", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "team-1-session" })],
      scopeTeamId: "team-1",
      serverConfirmedTeams: ["team-1:regular"],
    });
    useCurrentTeamStore.setState({
      team: { id: "team-2", name: "Other", slug: "other" },
    } as never);

    let rowsDuringFetch: string[] = [];
    mocks.listCurrentActorSessionsV2.mockImplementationOnce(async () => {
      rowsDuringFetch = useSessionListStore.getState().rows.map((row) => row.id);
      return { rows: [{ ...sessionRow({ id: "team-2-session" }), team_id: "team-2" }] };
    });

    await useSessionListStore.getState().loadFirstPage();

    // The list must not show the team being left while the switch is in flight.
    expect(rowsDuringFetch).toEqual([]);
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "team-2-session",
    ]);
    expect(useSessionListStore.getState().scopeTeamId).toBe("team-2");
  });

  // The empty-response guard keys on "the server has proved it can see rows".
  // That proof belongs to a team: team-1's rows say nothing about whether
  // team-2 is visible, so the guard must still apply after the switch — and
  // team-1's proof must survive for when the user switches back.
  it("keeps the empty-response guard per team across a switch", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({
      rows: [sessionRow({ id: "team-1-session" })],
      scopeTeamId: "team-1",
      serverConfirmedTeams: ["team-1:regular"],
    });
    useCurrentTeamStore.setState({
      team: { id: "team-2", name: "Other", slug: "other" },
    } as never);
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({ rows: [] });

    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().serverConfirmedTeams).toEqual(["team-1:regular"]);
    expect(useSessionListStore.getState().serverConfirmedTeams).not.toContain("team-2:regular");
  });

  it("keeps the scope on loadMore so page 2 cannot widen the list", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: {
      kind?: string;
      cursor?: unknown;
    }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      if (input.cursor) return { rows: [] };
      return { rows: [sessionRow({ id: "session-1" })] };
    });

    await useSessionListStore.getState().loadFirstPage(1);
    await useSessionListStore.getState().loadMore(1);

    expect(mocks.listCurrentActorSessionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ teamId: "team-1" }),
    );
  });

  // MQTT subscribes to every team's live topic, and open-session-deeplink seeds
  // a row for the team it is about to switch into — both write straight into
  // the store.
  it("ignores upserted rows from another team", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [], scopeTeamId: "team-1" });

    useSessionListStore.getState().upsertRows([
      sessionRow({ id: "mine" }),
      { ...sessionRow({ id: "theirs" }), team_id: "team-2" },
    ]);

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["mine"]);
  });

  // A slow first page for the team being LEFT must not land on the team being
  // entered. The in-flight de-dupe deliberately does not cover this: it only
  // shares a promise between callers asking for the same team, so a switch
  // starts a second run while the first is still awaiting.
  it("discards a first page that resolves after a team switch", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    let releaseTeam1: (v: { rows: unknown[] }) => void = () => {};
    mocks.listCurrentActorSessionsV2
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTeam1 = resolve as typeof releaseTeam1;
        }),
      )
      .mockResolvedValueOnce({
        rows: [{ ...sessionRow({ id: "team-2-session" }), team_id: "team-2" }],
      });

    const slowLoad = useSessionListStore.getState().loadFirstPage();

    useCurrentTeamStore.setState({
      team: { id: "team-2", name: "Other", slug: "other" },
    } as never);
    await useSessionListStore.getState().loadFirstPage();

    // team-1's page only now comes back.
    releaseTeam1({ rows: [sessionRow({ id: "team-1-session" })] });
    await slowLoad;

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual([
      "team-2-session",
    ]);
    expect(useSessionListStore.getState().scopeTeamId).toBe("team-2");
  });

  // resetClientChatState runs from a sibling effect on the same team switch and
  // nulls the scope while the load is in flight; its follow-up loadFirstPage is
  // swallowed by the de-dupe, so the commit is the only thing that can restore
  // it. A null scope would silently disable loadMore and the cross-team filter.
  it("restores scopeTeamId when a concurrent reset nulls it mid-flight", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2.mockImplementationOnce(async () => {
      useSessionListStore.setState({ scopeTeamId: null, loadedTeamId: null });
      return { rows: [sessionRow({ id: "session-1" })] };
    });

    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().scopeTeamId).toBe("team-1");
    expect(useSessionListStore.getState().loadedTeamId).toBe("team-1");
  });

  // A failed page must stay distinguishable from a loaded one, or App.tsx's
  // "already scoped to this team" guard would never retry it.
  it("leaves loadedTeamId unset when the first page fails", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2.mockRejectedValueOnce(new Error("boom"));

    await useSessionListStore.getState().loadFirstPage();

    expect(useSessionListStore.getState().loadedTeamId).toBeNull();
    expect(useSessionListStore.getState().scopeTeamId).toBe("team-1");
  });

  // The guard hedges against a fail-closed visibility gate. A team that really
  // is empty never gets confirmed, so an unbounded guard would serve stale
  // cache rows for the rest of the session.
  it("keeps cached rows through one empty page, then believes the second", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    useSessionListStore.setState({ rows: [sessionRow({ id: "cached-1" })] });

    await useSessionListStore.getState().loadFirstPage();
    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["cached-1"]);

    await useSessionListStore.getState().loadFirstPage();
    expect(useSessionListStore.getState().rows).toEqual([]);
  });

  // Before the first page commits the scope is null, but the active team is
  // already known — cron seeds a row for the team it just entered.
  it("filters upserted rows against the active team before the first load", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    useSessionListStore.setState({ rows: [], scopeTeamId: null });

    useSessionListStore.getState().upsertRows([
      sessionRow({ id: "mine" }),
      { ...sessionRow({ id: "theirs" }), team_id: "team-2" },
    ]);

    expect(useSessionListStore.getState().rows.map((row) => row.id)).toEqual(["mine"]);
  });

  it("shows a new empty session once, then reconciles archive and restore without a message", async () => {
    const { useSessionListStore: store } = await import("./session-list-store");
    const { handleInboxEnvelope, SESSION_LIST_REFRESH_MS, resetSessionListRefreshForTests } =
      await import("@/lib/messages/inbox-handler");
    const empty = { ...sessionRow({ last_message_at: null }), last_message_preview: null };
    let visible = false;
    mocks.listCurrentActorSessionsV2.mockImplementation(async ({ kind }) => ({
      rows: visible && kind === "regular" ? [empty] : [],
      nextCursor: null,
    }));
    await store.getState().load();
    expect(store.getState().rows).toEqual([]);
    const hint = {
      topic: "inbox/user-1",
      bytes: new TextEncoder().encode(JSON.stringify({ v: 2, type: "session.list", team_id: "team-1" })),
    };
    vi.useFakeTimers();
    try {
      visible = true;
      handleInboxEnvelope(hint, "user-1", store.getState());
      handleInboxEnvelope(hint, "user-1", store.getState());
      await vi.advanceTimersByTimeAsync(SESSION_LIST_REFRESH_MS);
      expect(store.getState().rows).toEqual([empty]);
      expect(store.getState().attentionBySessionId).toEqual({});

      visible = false;
      handleInboxEnvelope(hint, "user-1", store.getState());
      await vi.advanceTimersByTimeAsync(SESSION_LIST_REFRESH_MS);
      expect(store.getState().rows).toEqual([]);

      visible = true;
      handleInboxEnvelope(hint, "user-1", store.getState());
      await vi.advanceTimersByTimeAsync(SESSION_LIST_REFRESH_MS);
      expect(store.getState().rows.map((row) => row.id)).toEqual(["session-1"]);
    } finally {
      resetSessionListRefreshForTests();
      vi.useRealTimers();
    }
  });

  it("refreshes the visible kind after reconnect even with an older page in flight", async () => {
    const { useSessionListStore: store } = await import("./session-list-store");
    const old = { ...sessionRow(), source: "gateway" };
    const updated = { ...old, last_message_preview: "while disconnected" };
    const added = { ...old, id: "new" };
    store.setState({ listKind: "channel", rows: [old] });
    let finish!: (page: { rows: unknown[] }) => void;
    mocks.listCurrentActorSessionsV2
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ rows: [updated, added] });

    const before = store.getState().load();
    const recovery = store.getState().refreshAfterInvalidation();
    finish({ rows: [old] });
    await Promise.all([before, recovery]);

    expect(mocks.listCurrentActorSessionsV2).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ teamId: "team-1", kind: "channel", cursor: null }),
    );
    expect(store.getState().listKind).toBe("channel");
    expect(store.getState().rows).toEqual(expect.arrayContaining([updated, added]));
    expect(store.getState().kindStale.regular).toBe(true);
    expect(store.getState().kindStale.channel).toBe(false);
  });

  it("does not fetch for a signed-out client or a team still owned by the previous user", async () => {
    const { useSessionListStore: store } = await import("./session-list-store");
    useCurrentTeamStore.setState({ teamUserId: "previous-user" });
    await store.getState().refreshAfterInvalidation();
    useAuthStore.setState({ session: null });
    await store.getState().refreshAfterInvalidation();
    expect(mocks.listCurrentActorSessionsV2).not.toHaveBeenCalled();
  });

  it("ignores a reconnect page that arrives after sign-out", async () => {
    const { useSessionListStore: store } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2.mockResolvedValueOnce({ rows: [sessionRow()] });
    const recovery = store.getState().refreshAfterInvalidation();
    useAuthStore.setState({ session: null });
    await store.getState().load();
    await recovery;
    expect(store.getState().rows).toEqual([]);
    expect(store.getState().loadedTeamId).toBeNull();
  });

  it("shares one request between concurrent first-page loads of the same team", async () => {
    const { useSessionListStore } = await import("./session-list-store");
    mocks.listCurrentActorSessionsV2.mockImplementation(async (input: { kind?: string }) => {
      if (input.kind && input.kind !== "regular") {
        return { rows: [], nextCursor: null };
      }
      return { rows: [sessionRow({ id: "session-1" })] };
    });

    await Promise.all([
      useSessionListStore.getState().loadFirstPage(),
      useSessionListStore.getState().loadFirstPage(),
      useSessionListStore.getState().load(),
    ]);

    const regularCalls = mocks.listCurrentActorSessionsV2.mock.calls.filter(
      (call) => !call[0]?.kind || call[0].kind === "regular",
    );
    expect(regularCalls).toHaveLength(1);
  });
});
