import {
  cloudApiBaseUrl,
  createCloudApiClient,
  CloudApiError,
} from "../../lib/cloud-api/client";
import {
  mapMessageRecord,
  type SessionMessage,
  type SessionSummary,
} from "./session-types";
import type { TurnTraceLocation } from "./turn-trace";

type CreateCloudSessionsApiOptions = {
  getAccessToken: () => Promise<string | null>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

type SessionMode = "solo" | "collab" | "control";

type OutgoingMessageInput = {
  id: string;
  teamId: string;
  sessionId: string;
  senderActorId: string;
  content: string;
  createdAt?: string;
  metadata?: unknown | null;
  model?: string | null;
  turnId?: string | null;
  replyToMessageId?: string | null;
};

type CloudSessionFull = {
  id: string;
  teamId: string;
  title: string | null;
  mode: string;
  ideaId: string | null;
  primaryAgentId: string | null;
  createdByActorId: string | null;
  summary: string | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  participantCount: number;
  hasUnread: boolean;
  /** Capped at 100; null/absent on databases that predate it. */
  unreadCount?: number | null;
  /** The caller's read marker; null when never read, absent on older servers. */
  lastReadAt?: string | null;
  /** First participants by join time, at most 4; GET /v1/sessions only. */
  participantActorIds?: string[] | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** The app the session belongs to; absent on older servers. */
  appId?: string | null;
  /** `user` | `cron` | `gateway` | `thread`; absent on older servers. */
  source?: string | null;
};

type CloudMessage = {
  id: string;
  teamId: string;
  sessionId: string;
  turnId: string | null;
  senderActorId: string | null;
  replyToMessageId: string | null;
  kind: string;
  content: string;
  metadata: unknown | null;
  model: string | null;
  createdAt: string;
  updatedAt: string | null;
  attachments?: unknown | null;
};

/** A row of `session_participants`, joined to the actor directory. */

/** "Helpful" / "Not helpful" on an agent reply (`/v1/feedback`, iOS `setFeedback`). */
export type FeedbackKind = "positive" | "negative";

export type MessageFeedbackRecord = {
  messageId: string;
  actorId: string;
  kind: FeedbackKind;
};

export type SessionParticipantRecord = {
  actorId: string;
  actorType: string | null;
  displayName: string;
  role: string | null;
  /** Agent's workspace for this session (ADR-0005); null on member rows. */
  workspaceId: string | null;
  /** Agent's model for this session; null on member rows. */
  model: string | null;
  avatarUrl: string | null;
};

/** Server-side cap in FC's `parseLimit`; a larger `limit` is rejected as a 400. */
const MAX_PAGE_SIZE = 100;

/**
 * Walks `GET /v1/sessions?teamId=…` to exhaustion.
 *
 * Replaces `GET /v1/teams/:teamId/sessions`, which returned a team's whole
 * session list in one response. That endpoint fell over on large teams: it
 * counted participants with a query that put every session id in the URL,
 * which crossed the gateway's request-line limit and surfaced as an opaque
 * 500. The replacement is paginated, so a caller that wants everything pages.
 *
 * `kind=regular` leaves out cron runs on the server. Expo has no cron view
 * (iOS keeps them behind a toggle), and a scheduled job can add a session per
 * run, so downloading them only to never show them was most of the walk.
 */
async function listAllTeamSessions(
  client: { get: <T>(path: string) => Promise<T> },
  teamId: string,
): Promise<CloudSessionFull[]> {
  // Bounded so a server that keeps returning a cursor cannot spin forever.
  const MAX_PAGES = 100;
  const all: CloudSessionFull[] = [];
  let cursor: string | null = null;
  let pages = 0;

  do {
    const params = new URLSearchParams({ teamId, kind: "regular", limit: String(MAX_PAGE_SIZE) });
    if (cursor) params.set("cursor", cursor);
    const response = await client.get<{ items?: CloudSessionFull[]; nextCursor?: string | null }>(
      `/v1/sessions?${params.toString()}`,
    );
    all.push(...(response.items ?? []));
    cursor = response.nextCursor ?? null;
    pages += 1;
  } while (cursor && pages < MAX_PAGES);

  return all;
}

/** `unreadCount > 0` when the server reports a count; otherwise its `hasUnread`. */
export function sessionHasUnread(row: { hasUnread?: boolean | null; unreadCount?: number | null }): boolean {
  if (typeof row.unreadCount === "number" && Number.isFinite(row.unreadCount)) return row.unreadCount > 0;
  return row.hasUnread ?? false;
}

function mapSession(row: CloudSessionFull): SessionSummary {
  return {
    sessionId: row.id,
    teamId: row.teamId,
    title: row.title ?? "",
    summary: row.summary ?? "",
    participantCount: row.participantCount ?? 0,
    // The list carries the first few participants for the row avatar; the
    // full roster comes from `/participants` (`getSession`).
    participantActorIds: Array.isArray(row.participantActorIds) ? row.participantActorIds : [],
    lastMessagePreview: row.lastMessagePreview ?? "",
    lastMessageAt: row.lastMessageAt ?? "",
    createdAt: row.createdAt ?? "",
    createdBy: row.createdByActorId ?? "",
    // The count is the truth when the server sends one: `hasUnread` used to
    // be set by the newest message alone, so a session whose last message was
    // your own showed an empty dot. Older servers send only the flag.
    hasUnread: sessionHasUnread(row),
    unreadCount: row.unreadCount ?? 0,
    ...(row.lastReadAt ? { lastReadAt: row.lastReadAt } : {}),
    primaryAgentId: row.primaryAgentId ?? "",
    ideaId: row.ideaId ?? "",
    appId: row.appId ?? "",
    source: row.source ?? "",
  };
}

function mapMessage(row: CloudMessage): SessionMessage {
  // Reuse the canonical record mapper (attachment coercion + defaults) by
  // projecting the camelCase Cloud API row onto the snake_case record shape.
  return mapMessageRecord({
    id: row.id,
    team_id: row.teamId,
    session_id: row.sessionId,
    turn_id: row.turnId,
    sender_actor_id: row.senderActorId,
    reply_to_message_id: row.replyToMessageId,
    kind: row.kind,
    content: row.content,
    metadata: row.metadata,
    model: row.model,
    created_at: row.createdAt,
    attachments: row.attachments,
  });
}

export function createCloudSessionsApi(options: CreateCloudSessionsApiOptions) {
  const client = createCloudApiClient({
    getAccessToken: options.getAccessToken,
    baseUrl: options.baseUrl ?? cloudApiBaseUrl(),
    fetchImpl: options.fetchImpl,
  });

  // Bound to a name only so the object has one; callers destructure it, so no
  // method may reach a sibling through `this`.
  const api = {
    async listSessions(teamId: string, currentActorId?: string): Promise<SessionSummary[]> {
      // currentActorId is derived server-side from the bearer; kept for
      // signature parity with the legacy Supabase implementation.
      void currentActorId;
      return (await listAllTeamSessions(client, teamId)).map(mapSession);
    },

    async listSessionsForIdea(
      teamId: string,
      ideaId: string,
      limit = 5,
    ): Promise<SessionSummary[]> {
      // Filtered by the server. This used to pull the whole team list and
      // filter in the client, which only worked because the old endpoint was
      // unpaginated — against a paginated one it would silently miss matches
      // that fall on a later page. Rows come back ordered by last_message_at
      // desc, so a plain limit is the top-N.
      const params = new URLSearchParams({
        teamId,
        ideaId,
        limit: String(Math.min(limit, MAX_PAGE_SIZE)),
      });
      const response = await client.get<{ items?: CloudSessionFull[] }>(
        `/v1/sessions?${params.toString()}`,
      );
      return (response.items ?? []).map(mapSession);
    },

    async getSession(teamId: string, sessionId: string): Promise<SessionSummary | null> {
      // teamId is required on session reads — it resolves the caller's actor
      // (one actor row per user per team) and scopes the lookup, so an id from
      // another team is a 404 rather than an RLS-filtered empty row.
      try {
        const row = await client.get<CloudSessionFull>(
          `/v1/sessions/${encodeURIComponent(sessionId)}?teamId=${encodeURIComponent(teamId)}`,
        );
        const session = mapSession(row);
        // Neither session read returns who is in the session, and everything
        // in the detail screen that addresses an agent keys off
        // `participantActorIds`: the agent chip bar, the `@` popup, and the
        // mention ids a send carries. Left empty, every follow-up message went
        // out with `mention_actor_ids: []`, which the daemon silent-queues —
        // no agent ever answered anything after the first message. iOS builds
        // its chip bar from this same participants read.
        try {
          const participants = await client.get<{ items?: Array<{ actorId?: string | null }> }>(
            `/v1/sessions/${encodeURIComponent(sessionId)}/participants`,
          );
          const ids = (participants.items ?? [])
            .map((item) => item.actorId)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          session.participantActorIds = ids;
          // The single-session read also leaves out `participantCount`.
          if (row.participantCount == null) session.participantCount = ids.length;
        } catch {
          // Membership is best-effort here; the session itself loaded.
        }
        return session;
      } catch (error) {
        if (error instanceof CloudApiError && error.status === 404) return null;
        throw error;
      }
    },

    // One page of history, newest-last, walking BACKWARD: no cursor gives the
    // tail of the conversation and `nextCursor` reaches older pages. The server
    // caps the page (it used to return the whole history, which took 6.1s /
    // 3.7MB at 6k messages and 500'd past ~40k).
    async listMessagesPage(
      teamId: string,
      sessionId: string,
      opts: { limit?: number; cursor?: string | null } = {},
    ): Promise<{ items: SessionMessage[]; nextCursor: string | null }> {
      void teamId;
      const params = new URLSearchParams();
      if (opts.limit != null) params.set("limit", String(opts.limit));
      if (opts.cursor) params.set("cursor", opts.cursor);
      const query = params.toString();
      const response = await client.get<{ items?: CloudMessage[]; nextCursor?: string | null }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ""}`,
      );
      return {
        items: (response.items ?? []).map(mapMessage),
        nextCursor: response.nextCursor ?? null,
      };
    },

    async insertOutgoingMessage(input: OutgoingMessageInput): Promise<void> {
      if (!input.id) {
        throw new Error("Cloud API message insert requires a stable message id.");
      }
      const body: Record<string, unknown> = {
        id: input.id,
        teamId: input.teamId,
        senderActorId: input.senderActorId,
        kind: "text",
        content: input.content,
        metadata: input.metadata ?? null,
        model: input.model ?? null,
        turnId: input.turnId ?? null,
        replyToMessageId: input.replyToMessageId ?? null,
      };
      if (input.createdAt) {
        body.createdAt = input.createdAt;
      }
      await client.post(
        `/v1/sessions/${encodeURIComponent(input.sessionId)}/messages`,
        body,
        { idempotencyKey: input.id },
      );
    },

    async resolveMemberActorId(teamId: string, userId: string): Promise<string | null> {
      const params = new URLSearchParams({ teamId, userId });
      const result = await client.get<{ id?: string } | null>(
        `/v1/directory/current-member-actor?${params.toString()}`,
      );
      return result?.id ?? null;
    },

    async updateMessageContent(messageId: string, content: string): Promise<void> {
      await client.patch(`/v1/messages/${encodeURIComponent(messageId)}`, { content });
    },

    async deleteMessage(messageId: string): Promise<void> {
      await client.del(`/v1/messages/${encodeURIComponent(messageId)}`);
    },

    /** All feedback on a session's messages; callers keep their own. */
    async listFeedback(sessionId: string): Promise<MessageFeedbackRecord[]> {
      const params = new URLSearchParams({ sessionId });
      const out = await client.get<{ items?: Array<Record<string, unknown>> } | null>(
        `/v1/feedback?${params.toString()}`,
      );
      return (out?.items ?? []).flatMap((row) => {
        const messageId = typeof row.messageId === "string" ? row.messageId : "";
        const actorId = typeof row.actorId === "string" ? row.actorId : "";
        const kind = row.kind === "positive" || row.kind === "negative" ? row.kind : null;
        return messageId && actorId && kind ? [{ messageId, actorId, kind }] : [];
      });
    },

    async submitFeedback(input: {
      messageId: string;
      actorId: string;
      teamId: string;
      sessionId: string | null;
      kind: FeedbackKind;
    }): Promise<void> {
      await client.post("/v1/feedback", {
        messageId: input.messageId,
        actorId: input.actorId,
        teamId: input.teamId,
        sessionId: input.sessionId,
        kind: input.kind,
      });
    },

    async deleteFeedback(messageId: string, actorId: string): Promise<void> {
      const params = new URLSearchParams({ actorId });
      await client.del(`/v1/feedback/${encodeURIComponent(messageId)}?${params.toString()}`);
    },

    /** Where a finished turn's trace lives; null when none was uploaded (404). */
    async turnTraceLocation(
      teamId: string,
      sessionId: string,
      turnId: string,
    ): Promise<TurnTraceLocation | null> {
      const params = new URLSearchParams({ teamId });
      try {
        const out = await client.get<{ downloadUrl?: string; size?: number; sha256?: string } | null>(
          `/v1/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/trace?${params.toString()}`,
        );
        if (!out?.downloadUrl) return null;
        return { downloadUrl: out.downloadUrl, size: out.size ?? 0, sha256: out.sha256 ?? "" };
      } catch (err) {
        if (err instanceof CloudApiError && err.status === 404) return null;
        throw err;
      }
    },

    async renameSession(sessionId: string, title: string): Promise<void> {
      await client.patch(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
        title,
        titleLocked: true,
      });
    },

    async setSessionArchived(sessionId: string, archivedAt: string | null): Promise<void> {
      await client.patch(`/v1/sessions/${encodeURIComponent(sessionId)}`, { archivedAt });
    },

    async createSession(input: {
      teamId: string;
      title: string;
      mode?: SessionMode;
      primaryAgentId?: string | null;
      ideaId?: string | null;
      /**
       * Everyone to seed into `session_participants`, agents included. FC seeds
       * only the creator plus this list — not `primaryAgentId` — so leaving the
       * agent out produced sessions with no agent member: nothing to @-mention
       * and nobody to answer. iOS sends the same list.
       */
      participantActorIds?: ReadonlyArray<string>;
      /** The app this session belongs to (`sessions.app_id`); settable only here. */
      appId?: string | null;
      /**
       * Seat workspace per agent actor. Omitted leaves each seat on the
       * agent's default workspace; every entry must name a workspace with a
       * path, or the create is refused.
       */
      workspaceByActorId?: Readonly<Record<string, string>>;
    }): Promise<string> {
      const response = await client.post<{ sessionId?: string; id?: string }>("/v1/sessions", {
        teamId: input.teamId,
        title: input.title,
        mode: input.mode ?? "collab",
        primaryAgentId: input.primaryAgentId ?? null,
        ideaId: input.ideaId ?? null,
        participantActorIds: [...(input.participantActorIds ?? [])],
        ...(input.appId ? { appId: input.appId } : {}),
        ...(input.workspaceByActorId && Object.keys(input.workspaceByActorId).length > 0
          ? { workspaceByActorId: { ...input.workspaceByActorId } }
          : {}),
      });
      const sessionId = response?.sessionId ?? response?.id;
      if (!sessionId || typeof sessionId !== "string") {
        throw new Error("create_session returned no session id");
      }
      return sessionId;
    },

    async markSessionRead(
      sessionId: string,
      actorId: string,
      lastMessageId: string | null,
    ): Promise<void> {
      // The current actor is derived from the bearer server-side.
      void actorId;
      await client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/mark-viewed`, {
        lastReadMessageId: lastMessageId,
      });
    },

    async markSessionUnread(sessionId: string, actorId: string): Promise<void> {
      void actorId;
      await client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/mark-unread`);
    },

    async addParticipants(
      sessionId: string,
      actorIds: ReadonlyArray<string>,
    ): Promise<void> {
      // FC's participants POST is single-actor + idempotent (upsert on
      // session_id,actor_id), so we loop one call per actor.
      for (const actorId of actorIds) {
        if (!actorId) continue;
        await client.post(`/v1/sessions/${encodeURIComponent(sessionId)}/participants`, {
          actorId,
        });
      }
    },

    async removeParticipant(sessionId: string, actorId: string): Promise<void> {
      await client.del(
        `/v1/sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(actorId)}`,
      );
    },

    /**
     * Participants with their per-session agent state.
     *
     * `workspaceId` and `model` used to live on `agent_runtimes`; that table
     * was dropped on 2026-08-03 and the columns were backfilled onto
     * `session_participants` (ADR-0005). This is the endpoint iOS reads for
     * the member sheet, and the reason `/v1/sessions/:id/runtime-models`,
     * `/v1/agents/runtimes` and `/v1/runtime/:id/model` are gone — all three
     * answered 404 on the live API.
     *
     * Live runtime facts (status, available models) are not here: they arrive
     * over MQTT as retained `ActorPresence` (ADR-0004).
     */
    async listSessionParticipants(
      sessionId: string,
    ): Promise<SessionParticipantRecord[]> {
      type Row = {
        actorId?: string | null;
        actorType?: string | null;
        displayName?: string | null;
        role?: string | null;
        workspaceId?: string | null;
        model?: string | null;
        avatarUrl?: string | null;
      };
      const response = await client.get<{ items?: Row[] }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/participants`,
      );
      return (response.items ?? [])
        .filter((row): row is Row & { actorId: string } => Boolean(row.actorId))
        .map((row) => ({
          actorId: row.actorId,
          actorType: row.actorType ?? null,
          displayName: row.displayName ?? "",
          role: row.role ?? null,
          workspaceId: row.workspaceId ?? null,
          model: row.model ?? null,
          avatarUrl: row.avatarUrl ?? null,
        }));
    },
  };

  return api;
}
