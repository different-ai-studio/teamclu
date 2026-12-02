import type { ActorPresenceSnapshot } from "../actors/actor-presence";
import type { SessionMessage } from "./session-types";

/**
 * Approvals the agents are still waiting on in this session, as feed
 * messages, for the ones the feed does not already show.
 *
 * The live `permission_request` reaches only clients that had the session
 * open when it fired; a phone that opened it later saw nothing and the agent
 * waited. The daemon now keeps each pending approval in its retained presence
 * (`LiveSession.pending_permissions`). These messages have the same shape the
 * live path builds (`session-detail-controller.ts`), so the banner, the
 * answer and auto-approve treat them alike. Once the request is settled the
 * next presence no longer carries it and the message goes away.
 */
export function restoredPermissionMessages(input: {
  presenceByAgentId: ReadonlyMap<string, ActorPresenceSnapshot>;
  sessionId: string;
  teamId: string;
  messages: readonly SessionMessage[];
}): SessionMessage[] {
  const { presenceByAgentId, sessionId, teamId, messages } = input;
  if (!sessionId) return [];
  const shown = new Set<string>();
  for (const m of messages) {
    if (m.kind.trim().toLowerCase() !== "permission_request") continue;
    const meta = m.metadata && typeof m.metadata === "object" ? (m.metadata as Record<string, unknown>) : {};
    if (typeof meta.request_id === "string") shown.add(meta.request_id);
  }
  // Stable across renders: sit at the end of what is already there.
  const createdAt = messages.length > 0 ? messages[messages.length - 1].createdAt : new Date(0).toISOString();
  const out: SessionMessage[] = [];
  for (const [agentId, presence] of presenceByAgentId) {
    const live = presence.liveSessions.find((s) => s.sessionId === sessionId);
    for (const pr of live?.pendingPermissions ?? []) {
      if (!pr.requestId || shown.has(pr.requestId)) continue;
      shown.add(pr.requestId);
      out.push({
        content: pr.description,
        createdAt,
        kind: "permission_request",
        messageId: `restored-permission:${pr.requestId}`,
        metadata: {
          params: pr.params,
          request_id: pr.requestId,
          tool_id: pr.requestId,
          tool_name: pr.toolName,
          options: pr.options.map((o) => ({ id: o.optionId, kind: o.kind, name: o.name })),
          restored: true,
        },
        model: "",
        replyToMessageId: "",
        senderActorId: agentId,
        sessionId,
        teamId,
        turnId: "",
      });
    }
  }
  return out;
}
