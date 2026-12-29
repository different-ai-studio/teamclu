/**
 * Skill approvals — submit, decide, execute.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §2–§4
 *
 * Every decision that matters (who qualifies, single execution) is taken in
 * SQL under a row lock; this layer orders the steps and talks to the business
 * system. Once a request is claimed, every exit finishes it.
 */

import { randomUUID } from "node:crypto";
import { ApiError } from "../http-utils.js";
import { executeCall, matchesRule, matchesTemplate, moreSpecific, readApiCall, type ApiCall, type ApiMatch } from "./api-call.js";
import { executeWrite, readCurrent, type ConnectionTarget } from "./executor.js";
import type { Send } from "./outbound.js";
import { readActionCode, readParams, stableJson, type ParamField, type RequestTemplate } from "./validation.js";

export type CallerIdentity = { userId: string | null; actorId: string | null; actorType: string | null };
export type ActionRow = {
  id: string; team_id: string; code: string; name: string; params_schema: ParamField[];
  /** `api` is a rule: `write_request` holds its match. Absent reads as `change`. */
  kind?: "change" | "api";
  connection_id: string; read_request: RequestTemplate; write_request: RequestTemplate;
  version: number; status: string;
};
export type ConnectionRow = {
  id: string; team_id: string; name: string; base_url: string; auth_header: string;
  secret_ciphertext: string; status: string; direct_calls?: boolean;
};
export type RequestRow = {
  id: string; team_id: string; action_id: string; action_version: number;
  requester_user_id: string; requester_actor_id: string | null; agent_actor_id: string | null;
  session_id: string | null; trigger_message_id: string | null;
  params: Record<string, string | number>; before_values: Record<string, unknown>; reason: string;
  api_request?: ApiCall | null;
  status: string; decided_by_actor_id: string | null; decided_at: string | null; decision_note: string | null;
  executed_at: string | null; result_summary: Record<string, unknown> | null;
  expires_at: string; created_at: string;
};
export interface ApprovalStore {
  callerIdentity(teamId: string): Promise<CallerIdentity>;
  isTeamAdmin(teamId: string): Promise<boolean>;
  getActionByCode(teamId: string, code: string): Promise<ActionRow | null>;
  getAction(actionId: string): Promise<ActionRow | null>;
  getConnection(connectionId: string): Promise<ConnectionRow | null>;
  getConnectionByName(teamId: string, name: string): Promise<ConnectionRow | null>;
  listActiveActions(connectionId: string): Promise<ActionRow[]>;
  isActiveMember(teamId: string, userId: string): Promise<boolean>;
  memberReason(teamId: string, userId: string, actionId: string, ability: "submit" | "approve"): Promise<string | null>;
  hasOtherApprover(teamId: string, actionId: string, excludeUserId: string): Promise<boolean>;
  resolveTrigger(teamId: string, agentActorId: string, sessionId: string, messageId: string):
    Promise<{ userId: string; actorId: string } | { reason: string }>;
  insertRequest(row: Omit<RequestRow, "id" | "created_at" | "decided_by_actor_id" | "decided_at"
    | "decision_note" | "executed_at" | "result_summary">): Promise<RequestRow>;
  getRequest(teamId: string, id: string): Promise<RequestRow | null>;
  listRequests(teamId: string, opts: {
    statuses?: string[];
    limit: number;
    requesterUserId?: string | null;
    agentActorId?: string | null;
    excludeRequesterUserId?: string | null;
    approverUserId?: string | null;
  }): Promise<RequestRow[]>;
  settle(teamId: string): Promise<void>;
  claim(id: string, userId: string, actorId: string, note: string | null): Promise<string>;
  reject(id: string, userId: string, actorId: string, note: string | null): Promise<string>;
  finish(id: string, status: "succeeded" | "failed" | "unknown" | "stale", result: Record<string, unknown>): Promise<boolean>;
  /** Lease outcomes not yet announced; unacknowledged ones come back later. */
  takeDueNotices(limit: number): Promise<RequestRow[]>;
  ackNotice(id: string): Promise<void>;
}
export type SessionApprovalEvent = {
  teamId: string;
  sessionId: string;
  triggerMessageId: string | null;
  agentActorId: string | null;
  wake: boolean;
  request: ApprovalRequestView;
};
export type ServiceDeps = {
  store: ApprovalStore;
  send: Send;
  openSecret: (ciphertext: string) => string;
  now?: () => Date;
  /**
   * Resolves once the message is stored; `delivered` settles once it has gone
   * out to the agent. Posting the same outcome again reuses the same message.
   */
  postSessionEvent?: (event: SessionApprovalEvent) => Promise<{ delivered: Promise<void> } | undefined>;
};
export type ApprovalRequestView = {
  id: string; teamId: string; actionCode: string; actionName: string; status: string;
  params: Record<string, string | number>; paramLabels: Record<string, string>;
  beforeValues: Record<string, unknown>; reason: string;
  requesterActorId: string | null; agentActorId: string | null; sessionId: string | null;
  decidedByActorId: string | null; decidedAt: string | null; decisionNote: string | null;
  executedAt: string | null; result: Record<string, unknown> | null; expiresAt: string; createdAt: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TTL_MS = 24 * 60 * 60 * 1000;

function noteOf(body: unknown): string | null {
  const v = (body as any)?.note;
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 500) throw new ApiError(400, "validation_failed", "note must be at most 500 characters");
  return v;
}

function claimError(outcome: string): ApiError {
  if (outcome === "not_found") return new ApiError(404, "not_found", "approval request not found");
  if (outcome === "not_pending") return new ApiError(409, "approval_not_pending", "this request has already been decided");
  if (outcome === "expired") return new ApiError(409, "approval_expired", "this request has expired; submit a new one");
  if (outcome.startsWith("requester_")) {
    return new ApiError(409, "approval_stale", "the requester no longer qualifies; the request was voided");
  }
  return new ApiError(403, "approval_not_permitted", "you are not an approver for this action", { details: { reason: outcome } });
}

export function makeApprovalService(deps: ServiceDeps) {
  const { store, send, openSecret } = deps;
  const now = deps.now ?? (() => new Date());
  const actionNames = new Map<string, { code: string; name: string; labels: Record<string, string> }>();

  async function postToSession(row: RequestRow, wake: boolean) {
    if (!row.session_id || !deps.postSessionEvent) return;
    return deps.postSessionEvent({
      teamId: row.team_id,
      sessionId: row.session_id,
      triggerMessageId: row.trigger_message_id,
      agentActorId: row.agent_actor_id,
      wake,
      request: await view(row),
    });
  }

  async function notifySession(row: RequestRow, wake: boolean) {
    try {
      await postToSession(row, wake);
    } catch (err) {
      console.error("[approvals] session event failed (swallowed):", err);
    }
  }

  /**
   * Announce a decision. The database already owes the session this notice, so
   * anything that goes wrong here is retried by deliverDueNotices. The approver
   * does not wait for the agent to be reached.
   */
  async function announceOutcome(row: RequestRow) {
    try {
      const posted = await postToSession(row, true);
      // Still open: the final outcome is owed separately and must stay owed.
      if (!row.session_id || row.status === "pending" || row.status === "executing") return;
      void Promise.resolve(posted?.delivered)
        .then(() => store.ackNotice(row.id))
        .catch((err) => console.error(`[approvals] notice for ${row.id} not confirmed, will retry:`, err));
    } catch (err) {
      console.error(`[approvals] notice for ${row.id} failed, will retry:`, err);
    }
  }

  async function view(row: RequestRow): Promise<ApprovalRequestView> {
    let meta = actionNames.get(row.action_id);
    if (!meta) {
      const a = await store.getAction(row.action_id);
      meta = {
        code: a?.code ?? "",
        name: a?.name ?? "",
        labels: Object.fromEntries((a?.params_schema ?? []).map((p) => [p.name, p.label])),
      };
      actionNames.set(row.action_id, meta);
    }
    const call = row.api_request;
    // Shown through params so every client that renders a request shows this one.
    const shown = call
      ? {
          params: {
            request: `${call.method} ${call.path}`,
            ...(call.body === null ? {} : { body: JSON.stringify(call.body, null, 2) }),
          },
          labels: { request: "请求", body: "内容" },
        }
      : { params: row.params, labels: meta.labels };
    return {
      id: row.id, teamId: row.team_id, actionCode: meta.code, actionName: meta.name, status: row.status,
      params: shown.params, paramLabels: shown.labels, beforeValues: row.before_values, reason: row.reason,
      requesterActorId: row.requester_actor_id, agentActorId: row.agent_actor_id, sessionId: row.session_id,
      decidedByActorId: row.decided_by_actor_id, decidedAt: row.decided_at, decisionNote: row.decision_note,
      executedAt: row.executed_at, result: row.result_summary, expiresAt: row.expires_at, createdAt: row.created_at,
    };
  }

  async function humanMember(teamId: string) {
    const caller = await store.callerIdentity(teamId);
    if (!caller.actorId || caller.actorType !== "member" || !caller.userId) {
      throw new ApiError(403, "human_member_required", "only a human member of this team can do this");
    }
    return { userId: caller.userId, actorId: caller.actorId };
  }

  function target(conn: ConnectionRow): ConnectionTarget {
    return { baseUrl: conn.base_url, authHeader: conn.auth_header, secret: openSecret(conn.secret_ciphertext) };
  }

  async function canSee(teamId: string, row: RequestRow, caller: CallerIdentity): Promise<boolean> {
    if (caller.actorId && caller.actorId === row.agent_actor_id) return true;
    if (caller.actorType !== "member" || !caller.userId) return false;
    if (caller.userId === row.requester_user_id) return true;
    if ((await store.memberReason(teamId, caller.userId, row.action_id, "approve")) === null) return true;
    return store.isTeamAdmin(teamId);
  }

  async function finishDecided(
    id: string,
    status: "succeeded" | "failed" | "unknown" | "stale",
    result: Record<string, unknown>,
  ) {
    try {
      await store.finish(id, status, result);
    } catch {
      try {
        await store.finish(id, status, result);
      } catch {
        // Leave the row executing so settle can mark it unknown.
      }
    }
  }

  /** The person behind this submission; an agent has to name the message that asked it. */
  async function whoAsked(teamId: string, caller: CallerIdentity, b: Record<string, unknown>) {
    if (!caller.actorId) throw new ApiError(403, "forbidden", "not a member of this team");
    let requester: { userId: string; actorId: string };
    let agentActorId: string | null = null;
    let sessionId: string | null = null;
    let triggerMessageId: string | null = null;
    if (caller.actorType === "agent") {
      if (typeof b.sessionId !== "string" || !UUID_RE.test(b.sessionId)) {
        throw new ApiError(400, "validation_failed", "sessionId is required for an agent");
      }
      if (typeof b.triggerMessageId !== "string" || !UUID_RE.test(b.triggerMessageId)) {
        throw new ApiError(400, "validation_failed", "triggerMessageId is required for an agent");
      }
      const t = await store.resolveTrigger(teamId, caller.actorId, b.sessionId, b.triggerMessageId);
      if ("reason" in t) throw new ApiError(403, "requester_unresolved", "cannot tell who asked for this", { details: { reason: t.reason } });
      requester = t;
      agentActorId = caller.actorId;
      sessionId = b.sessionId;
      triggerMessageId = b.triggerMessageId;
    } else if (caller.actorType === "member" && caller.userId) {
      requester = { userId: caller.userId, actorId: caller.actorId };
    } else {
      throw new ApiError(403, "forbidden", "this caller cannot submit approvals");
    }
    return { requester, agentActorId, sessionId, triggerMessageId };
  }

  return {
    async submit(teamId: string, body: unknown) {
      const b = (body ?? {}) as Record<string, unknown>;
      const code = readActionCode(b.action);
      const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 500) : "";
      const caller = await store.callerIdentity(teamId);
      if (!caller.actorId) throw new ApiError(403, "forbidden", "not a member of this team");

      const action = await store.getActionByCode(teamId, code);
      if (!action || action.status !== "active" || action.kind === "api") {
        throw new ApiError(404, "approval_action_not_found", `no active approval action ${code}`);
      }
      const params = readParams(action.params_schema, b.params);

      const { requester, agentActorId, sessionId, triggerMessageId } = await whoAsked(teamId, caller, b);

      const denied = await store.memberReason(teamId, requester.userId, action.id, "submit");
      if (denied) throw new ApiError(403, "approval_not_permitted", "the requester may not submit this action", { details: { reason: denied } });
      if (!(await store.hasOtherApprover(teamId, action.id, requester.userId))) {
        throw new ApiError(409, "no_eligible_approver", "nobody in this team can approve this action");
      }
      const conn = await store.getConnection(action.connection_id);
      if (!conn || conn.status !== "active") {
        throw new ApiError(409, "approval_connection_unavailable", "the business connection is not available");
      }
      const before = await readCurrent(send, target(conn), action.read_request, params);

      const row = await store.insertRequest({
        team_id: teamId, action_id: action.id, action_version: action.version,
        requester_user_id: requester.userId, requester_actor_id: requester.actorId,
        agent_actor_id: agentActorId, session_id: sessionId, trigger_message_id: triggerMessageId,
        params, before_values: before, reason, status: "pending",
        expires_at: new Date(now().getTime() + TTL_MS).toISOString(),
      });
      await notifySession(row, false);
      return { decision: "require_approval" as const, request: await view(row) };
    },

    /** One write request: waits for approval if a rule matches, is sent now if none does. */
    async call(teamId: string, body: unknown) {
      const b = (body ?? {}) as Record<string, unknown>;
      const call = readApiCall(b);
      const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 500) : "";
      const name = typeof b.connection === "string" ? b.connection.trim() : "";
      if (!name) throw new ApiError(400, "validation_failed", "connection is required");
      const asked = await whoAsked(teamId, await store.callerIdentity(teamId), b);
      if (!(await store.isActiveMember(teamId, asked.requester.userId))) {
        throw new ApiError(403, "approval_not_permitted", "the requester is not an active member of this team");
      }

      const conn = await store.getConnectionByName(teamId, name);
      if (!conn) throw new ApiError(404, "not_found", `no business connection named ${name}`);
      if (conn.status !== "active") {
        throw new ApiError(409, "approval_connection_unavailable", "the business connection is not available");
      }
      if (!conn.direct_calls) {
        throw new ApiError(409, "direct_calls_disabled", "this connection does not allow direct calls; a team admin can turn it on");
      }

      const actions = await store.listActiveActions(conn.id);
      const covered = actions.find((a) => a.kind !== "api" && matchesTemplate(a.write_request, call));
      if (covered) {
        throw new ApiError(409, "approval_action_required", `use: amuxd approval request ${covered.code}`);
      }
      const rule = actions
        .filter((a) => a.kind === "api" && matchesRule(a.write_request as ApiMatch, call))
        .sort((x, y) => moreSpecific(x.write_request as ApiMatch, y.write_request as ApiMatch) || x.code.localeCompare(y.code))[0];

      if (rule) {
        if (!(await store.hasOtherApprover(teamId, rule.id, asked.requester.userId))) {
          throw new ApiError(409, "no_eligible_approver", "nobody in this team can approve this request");
        }
        const row = await store.insertRequest({
          team_id: teamId, action_id: rule.id, action_version: rule.version,
          requester_user_id: asked.requester.userId, requester_actor_id: asked.requester.actorId,
          agent_actor_id: asked.agentActorId, session_id: asked.sessionId, trigger_message_id: asked.triggerMessageId,
          params: {}, before_values: {}, api_request: call, reason, status: "pending",
          expires_at: new Date(now().getTime() + TTL_MS).toISOString(),
        });
        await notifySession(row, false);
        return { decision: "require_approval" as const, request: await view(row) };
      }

      const callId = randomUUID();
      const { outcome, response } = await executeCall(send, target(conn), call, callId);
      // The only trace of a write nobody approved. The query and body may hold personal data.
      console.log("[approvals] direct call", JSON.stringify({
        callId, teamId, connectionId: conn.id, method: call.method, path: call.path.split("?")[0],
        requesterUserId: asked.requester.userId, agentActorId: asked.agentActorId, sessionId: asked.sessionId, ...outcome,
      }));
      const details = { details: { callId, ...outcome } };
      if (outcome.status === "failed") {
        const why = outcome.httpStatus ? `answered ${outcome.httpStatus}: ${response.slice(0, 500)}` : "could not be reached; nothing was sent";
        throw new ApiError(422, "business_call_failed", `the business system ${why}`, details);
      }
      if (outcome.status === "unknown") {
        throw new ApiError(409, "business_call_unknown",
          "the result is unknown and the change may have been made; check the business system, do not retry", details);
      }
      return { decision: "allow" as const, result: { httpStatus: outcome.httpStatus, body: response } };
    },

    async approve(teamId: string, requestId: string, body: unknown) {
      const me = await humanMember(teamId);
      const note = noteOf(body);
      await store.settle(teamId);
      const req = await store.getRequest(teamId, requestId);
      if (!req) throw new ApiError(404, "not_found", "approval request not found");

      const outcome = await store.claim(requestId, me.userId, me.actorId, note);
      if (outcome !== "claimed") throw claimError(outcome);

      try {
        const action = await store.getAction(req.action_id);
        const conn = action ? await store.getConnection(action.connection_id) : null;
        if (!action || action.status !== "active" || action.version !== req.action_version || !conn || conn.status !== "active") {
          await finishDecided(requestId, "stale", { reason: "action_changed" });
        } else if (req.api_request) {
          const { outcome } = conn.direct_calls
            ? await executeCall(send, target(conn), req.api_request, requestId)
            : { outcome: { status: "stale" as const, reason: "direct_calls_disabled" } };
          await finishDecided(requestId, outcome.status, outcome);
        } else {
          const t = target(conn);
          let current: Record<string, unknown> | null = null;
          try {
            current = await readCurrent(send, t, action.read_request, req.params);
          } catch {
            await finishDecided(requestId, "failed", { reason: "read_failed" });
          }
          if (current && stableJson(current) !== stableJson(req.before_values)) {
            await finishDecided(requestId, "stale", { reason: "data_changed", current });
          } else if (current) {
            const out = await executeWrite(send, t, action.write_request, req.params, requestId);
            await finishDecided(requestId, out.status, out);
          }
        }
      } catch {
        await finishDecided(requestId, "failed", { reason: "internal_error" });
      }
      const done = await store.getRequest(teamId, requestId);
      if (done) await announceOutcome(done);
      return view(done!);
    },

    async reject(teamId: string, requestId: string, body: unknown) {
      const me = await humanMember(teamId);
      const note = noteOf(body);
      if (!note) throw new ApiError(400, "validation_failed", "note is required when rejecting");
      await store.settle(teamId);
      const req = await store.getRequest(teamId, requestId);
      if (!req) throw new ApiError(404, "not_found", "approval request not found");
      const outcome = await store.reject(requestId, me.userId, me.actorId, note);
      if (outcome !== "rejected") throw claimError(outcome);
      const done = (await store.getRequest(teamId, requestId))!;
      await announceOutcome(done);
      return view(done);
    },

    /** Announce outcomes still owed: nobody was there, or the announcement failed. Not tied to a caller. */
    async deliverDueNotices(limit = 50) {
      for (const row of await store.takeDueNotices(limit)) {
        try {
          const posted = await postToSession(row, true);
          await posted?.delivered;
          await store.ackNotice(row.id);
        } catch (err) {
          console.error(`[approvals] notice for ${row.id} failed, will retry:`, err);
        }
      }
    },

    async get(teamId: string, requestId: string) {
      const caller = await store.callerIdentity(teamId);
      await store.settle(teamId);
      const row = await store.getRequest(teamId, requestId);
      if (!row || !(await canSee(teamId, row, caller))) throw new ApiError(404, "not_found", "approval request not found");
      return view(row);
    },

    async list(teamId: string, which: "mine" | "to_approve") {
      const caller = await store.callerIdentity(teamId);
      if (!caller.actorId) throw new ApiError(403, "forbidden", "not a member of this team");
      await store.settle(teamId);
      if (which === "mine") {
        const rows = await store.listRequests(teamId, {
          limit: 200,
          agentActorId: caller.actorId,
          requesterUserId: caller.actorType === "member" ? caller.userId : null,
        });
        const mine = rows.filter(
          (r) => r.agent_actor_id === caller.actorId || (caller.userId && r.requester_user_id === caller.userId && caller.actorType === "member"),
        );
        return Promise.all(mine.map(view));
      }
      if (caller.actorType !== "member" || !caller.userId) return [];
      const pending = await store.listRequests(teamId, {
        statuses: ["pending"],
        limit: 200,
        approverUserId: caller.userId,
      });
      const out: ApprovalRequestView[] = [];
      for (const r of pending) {
        if ((await store.memberReason(teamId, caller.userId, r.action_id, "approve")) === null) out.push(await view(r));
      }
      return out;
    },
  };
}
