/**
 * Skill approvals — submit, decide, execute.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §2–§4
 *
 * Every decision that matters (who qualifies, single execution) is taken in
 * SQL under a row lock; this layer orders the steps and talks to the business
 * system. Once a request is claimed, every exit finishes it.
 */

import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "../http-utils.js";
import { executeCall, matchesRule, matchesTemplate, moreSpecific, readApiCall, type ApiCall, type ApiMatch } from "./api-call.js";
import { executeWrite, readCurrent, type ConnectionTarget } from "./executor.js";
import type { Send } from "./outbound.js";
import { TOKEN_TTL_SECONDS, type TokenClaims } from "./signing-key.js";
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
  /** `token`: no credential is stored and the cloud never calls it. Absent reads as `forward`. */
  mode?: "forward" | "token";
  signing_key_id?: string | null;
};
export type RequestRow = {
  id: string; team_id: string; action_id: string; action_version: number;
  requester_user_id: string; requester_actor_id: string | null; agent_actor_id: string | null;
  session_id: string | null; trigger_message_id: string | null;
  params: Record<string, string | number>; before_values: Record<string, unknown>; reason: string;
  api_request?: ApiCall | null;
  status: string; decided_by_actor_id: string | null; decided_at: string | null; decision_note: string | null;
  decided_by_user_id?: string | null;
  executed_at: string | null; result_summary: Record<string, unknown> | null;
  expires_at: string; created_at: string;
};
/** One signed token. The request body is not here, only its digest. */
export type TokenCallRow = {
  id: string; team_id: string; connection_id: string; request_id: string | null;
  requester_user_id: string; requester_actor_id: string | null; approver_user_id: string | null;
  agent_actor_id: string | null; session_id: string | null; trigger_message_id: string | null;
  method: string; path: string; body_sha256: string; reason: string;
  issued_at: string; expires_at: string;
  outcome: string | null; http_status: number | null; reported_at: string | null;
};
export type TokenCallOutcome = "succeeded" | "failed" | "unknown" | "approval_required";
/** What token connections need on top of ApprovalStore. */
export interface TokenStore {
  /** The person's verified email, or null: nothing is signed for someone without one. */
  verifiedEmail(userId: string): Promise<string | null>;
  actorName(actorId: string): Promise<string | null>;
  /** The action a token connection owns; its `approve` roles are the connection's approvers. */
  builtinAction(connectionId: string): Promise<ActionRow | null>;
  insertCall(row: Omit<TokenCallRow, "id" | "issued_at" | "outcome" | "http_status" | "reported_at">): Promise<TokenCallRow>;
  getCall(teamId: string, id: string): Promise<TokenCallRow | null>;
  /** Stores the outcome once. Null when this call already has one. */
  reportCall(id: string, outcome: TokenCallOutcome, httpStatus: number | null): Promise<TokenCallRow | null>;
  /** approved -> executing, for the agent that submitted it. Answers taken, not_found, not_approved or expired. */
  takeForAgent(requestId: string, agentActorId: string): Promise<string>;
}
export type TokenDeps = {
  store: TokenStore;
  sign: (conn: ConnectionRow, claims: TokenClaims) => Promise<string>;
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
  /** Absent where token connections are not wired up; their endpoints then answer 501. */
  tokens?: TokenDeps;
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
const DIGEST_RE = /^[0-9a-f]{64}$/;
/** Same ceiling as a body the cloud sends itself. */
const MAX_HELD_BODY = 32_768;
const TOKEN_OUTCOMES: readonly TokenCallOutcome[] = ["succeeded", "failed", "unknown", "approval_required"];

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** A body is shown to the approver indented when it is JSON, and as it is when it is not. */
function shownBody(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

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
    const body = !call
      ? null
      : typeof call.bodyText === "string"
        ? (call.bodyText ? shownBody(call.bodyText) : null)
        : call.body === null ? null : JSON.stringify(call.body, null, 2);
    const shown = call
      ? {
          params: { request: `${call.method} ${call.path}`, ...(body === null ? {} : { body }) },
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

  function tokens(): TokenDeps {
    if (!deps.tokens) throw new ApiError(501, "not_supported", "token connections are not available on this deployment");
    return deps.tokens;
  }

  /**
   * The request's last word to the session when the agent's machine sent it.
   * The agent already has the answer in hand, so it is not woken again.
   */
  async function announceReported(row: RequestRow) {
    try {
      const posted = await postToSession(row, false);
      void Promise.resolve(posted?.delivered)
        .then(() => store.ackNotice(row.id))
        .catch((err) => console.error(`[approvals] notice for ${row.id} not confirmed, will retry:`, err));
    } catch (err) {
      console.error(`[approvals] notice for ${row.id} failed, will retry:`, err);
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
      if (conn.mode === "token") {
        throw new ApiError(409, "approval_connection_token_mode",
          "this connection signs requests for the agent's machine to send; the cloud does not call it");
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
      // A token connection: the cloud has nothing to send with. The request now
      // waits for the agent, and the notice is what tells the agent to send it.
      if (outcome === "approved") {
        const approved = (await store.getRequest(teamId, requestId))!;
        await announceOutcome(approved);
        return view(approved);
      }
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

    /**
     * Sign a token for one write request to a token connection. The cloud sees
     * the method, the path and the body's digest, never the body.
     */
    async issueToken(teamId: string, body: unknown) {
      const b = (body ?? {}) as Record<string, unknown>;
      const { method, path } = readApiCall({ method: b.method, path: b.path });
      if (typeof b.bodySha256 !== "string" || !DIGEST_RE.test(b.bodySha256)) {
        throw new ApiError(400, "validation_failed", "bodySha256 must be the lowercase hex SHA-256 of the body");
      }
      const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 500) : "";
      const name = typeof b.connection === "string" ? b.connection.trim() : "";
      if (!name) throw new ApiError(400, "validation_failed", "connection is required");
      const caller = await store.callerIdentity(teamId);
      if (caller.actorType !== "agent") {
        throw new ApiError(403, "forbidden", "a token is signed for an agent answering a person");
      }
      const asked = await whoAsked(teamId, caller, b);
      if (!(await store.isActiveMember(teamId, asked.requester.userId))) {
        throw new ApiError(403, "approval_not_permitted", "the requester is not an active member of this team");
      }

      const conn = await store.getConnectionByName(teamId, name);
      if (!conn) throw new ApiError(404, "not_found", `no business connection named ${name}`);
      if (conn.status !== "active") {
        throw new ApiError(409, "approval_connection_unavailable", "the business connection is not available");
      }
      if (conn.mode !== "token") {
        throw new ApiError(409, "approval_connection_forward_mode", "the cloud sends the requests of this connection; use approval-calls");
      }
      const t = tokens();
      const requester = await t.store.verifiedEmail(asked.requester.userId);
      if (!requester) {
        throw new ApiError(409, "requester_email_missing",
          "the person who asked has no verified email, so the business system cannot tell who they are; they can add one in account settings");
      }
      const agent = (asked.agentActorId ? await t.store.actorName(asked.agentActorId) : null) ?? "";
      const issuedAt = Math.floor(now().getTime() / 1000);
      const call = await t.store.insertCall({
        team_id: teamId, connection_id: conn.id, request_id: null,
        requester_user_id: asked.requester.userId, requester_actor_id: asked.requester.actorId, approver_user_id: null,
        agent_actor_id: asked.agentActorId, session_id: asked.sessionId, trigger_message_id: asked.triggerMessageId,
        method, path, body_sha256: b.bodySha256, reason,
        expires_at: new Date((issuedAt + TOKEN_TTL_SECONDS) * 1000).toISOString(),
      });
      const token = await t.sign(conn, {
        callId: call.id, audience: conn.name, issuedAt, requester, agent, method, path, bodySha256: b.bodySha256,
      });
      return { callId: call.id, token, baseUrl: conn.base_url, expiresAt: call.expires_at };
    },

    /**
     * What happened to a request sent with a token. When the business system
     * held it for approval, the body arrives here for the first time and an
     * approval request is made from it.
     */
    async reportTokenResult(teamId: string, callId: string, body: unknown) {
      const b = (body ?? {}) as Record<string, unknown>;
      const outcome = b.outcome as TokenCallOutcome;
      if (!TOKEN_OUTCOMES.includes(outcome)) {
        throw new ApiError(400, "validation_failed", `outcome must be one of ${TOKEN_OUTCOMES.join(", ")}`);
      }
      const httpStatus = b.httpStatus ?? null;
      if (httpStatus !== null && (!Number.isInteger(httpStatus) || (httpStatus as number) < 100 || (httpStatus as number) > 599)) {
        throw new ApiError(400, "validation_failed", "httpStatus must be an HTTP status code or null");
      }
      if (!UUID_RE.test(callId)) throw new ApiError(404, "not_found", "token call not found");
      const caller = await store.callerIdentity(teamId);
      const t = tokens();
      const call = await t.store.getCall(teamId, callId);
      if (!call || !caller.actorId || call.agent_actor_id !== caller.actorId) {
        throw new ApiError(404, "not_found", "token call not found");
      }

      // Checked before the outcome is stored, so a refused report can be sent again.
      let held: ApiCall | null = null;
      if (outcome === "approval_required" && !call.request_id) {
        const text = typeof b.bodyText === "string" ? b.bodyText : "";
        if (text.length > MAX_HELD_BODY) {
          throw new ApiError(400, "validation_failed", `bodyText must be at most ${MAX_HELD_BODY} characters`);
        }
        if (sha256Hex(text) !== call.body_sha256) {
          throw new ApiError(400, "validation_failed", "bodyText is not the body this token was signed for");
        }
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        held = {
          method: call.method as ApiCall["method"], path: call.path,
          body: typeof parsed === "object" ? parsed : null, bodyText: text,
        };
      }

      if (!(await t.store.reportCall(call.id, outcome, httpStatus as number | null))) {
        throw new ApiError(409, "approval_token_already_reported", "the result of this call was already reported");
      }

      // The request was approved and this was its one attempt: it ends here.
      if (call.request_id) {
        const status = outcome === "succeeded" || outcome === "unknown" ? outcome : "failed";
        const why = outcome === "succeeded" ? "ok"
          : outcome === "unknown" ? (httpStatus === null ? "no_response" : "business_system_error")
          : outcome === "approval_required" ? "approval_required_again"
          : httpStatus === null ? "not_sent" : "rejected_by_business_system";
        await finishDecided(call.request_id, status, { status, httpStatus, reason: why, callId: call.id });
        const done = await store.getRequest(teamId, call.request_id);
        if (done) await announceReported(done);
        return { recorded: true, ...(done ? { request: await view(done) } : {}) };
      }
      if (!held) return { recorded: true };

      const action = await t.store.builtinAction(call.connection_id);
      if (!action || action.status !== "active") {
        throw new ApiError(409, "approval_connection_unavailable", "the business connection is not available");
      }
      if (!(await store.hasOtherApprover(teamId, action.id, call.requester_user_id))) {
        throw new ApiError(409, "no_eligible_approver",
          "the business system asks for an approval, and nobody in this team can approve requests of this connection; a team admin sets the approvers on the connection");
      }
      const row = await store.insertRequest({
        team_id: teamId, action_id: action.id, action_version: action.version,
        requester_user_id: call.requester_user_id, requester_actor_id: call.requester_actor_id,
        agent_actor_id: call.agent_actor_id, session_id: call.session_id, trigger_message_id: call.trigger_message_id,
        params: {}, before_values: {}, api_request: held, reason: call.reason, status: "pending",
        expires_at: new Date(now().getTime() + TTL_MS).toISOString(),
      });
      await notifySession(row, false);
      return { recorded: true, decision: "require_approval" as const, request: await view(row) };
    },

    /**
     * The agent that submitted an approved request takes it, once: the stored
     * request comes back with a token that also names the approver. No trigger
     * message is needed; who asked and who approved are on the request.
     */
    async takeApprovedToken(teamId: string, requestId: string) {
      const caller = await store.callerIdentity(teamId);
      if (caller.actorType !== "agent" || !caller.actorId || !UUID_RE.test(requestId)) {
        throw new ApiError(404, "not_found", "approval request not found");
      }
      const t = tokens();
      await store.settle(teamId);
      const outcome = await t.store.takeForAgent(requestId, caller.actorId);
      if (outcome === "not_found") throw new ApiError(404, "not_found", "approval request not found");
      // Settling may have expired it a moment ago; say so rather than "not approved".
      const lapsed = outcome === "expired"
        || (outcome === "not_approved" && (await store.getRequest(teamId, requestId))?.status === "expired");
      if (lapsed) throw new ApiError(409, "approval_expired", "this request has expired; submit a new one");
      if (outcome !== "taken") {
        throw new ApiError(409, "approval_not_approved",
          "this request is not waiting to be sent: it is not approved, or it was already taken");
      }

      // Executing from here on: every exit hands out the token or finishes the request.
      let finished = false;
      const stop = async (status: "failed" | "stale", why: string, error: ApiError): Promise<never> => {
        finished = true;
        await finishDecided(requestId, status, { status, httpStatus: null, reason: why });
        throw error;
      };
      try {
        const req = await store.getRequest(teamId, requestId);
        const action = req ? await store.getAction(req.action_id) : null;
        const conn = action ? await store.getConnection(action.connection_id) : null;
        const held = req?.api_request;
        if (!req || !action || action.status !== "active" || action.version !== req.action_version
          || !conn || conn.status !== "active" || conn.mode !== "token"
          || !held || typeof held.bodyText !== "string" || !req.decided_by_user_id) {
          return await stop("stale", "action_changed",
            new ApiError(409, "approval_stale", "the connection changed after this request was made; submit a new one"));
        }
        const requester = await t.store.verifiedEmail(req.requester_user_id);
        const approver = await t.store.verifiedEmail(req.decided_by_user_id);
        if (!requester || !approver) {
          const who = requester ? "approver" : "requester";
          return await stop("failed", `${who}_email_missing`,
            new ApiError(409, `${who}_email_missing`, `the ${who} has no verified email; nothing was sent`));
        }
        const agent = (await t.store.actorName(caller.actorId)) ?? "";
        const issuedAt = Math.floor(now().getTime() / 1000);
        const bodySha256 = sha256Hex(held.bodyText);
        const call = await t.store.insertCall({
          team_id: teamId, connection_id: conn.id, request_id: req.id,
          requester_user_id: req.requester_user_id, requester_actor_id: req.requester_actor_id,
          approver_user_id: req.decided_by_user_id,
          agent_actor_id: caller.actorId, session_id: req.session_id, trigger_message_id: req.trigger_message_id,
          method: held.method, path: held.path, body_sha256: bodySha256, reason: req.reason,
          expires_at: new Date((issuedAt + TOKEN_TTL_SECONDS) * 1000).toISOString(),
        });
        const token = await t.sign(conn, {
          callId: call.id, audience: conn.name, issuedAt, requester, approver, agent,
          method: held.method, path: held.path, bodySha256,
        });
        return {
          callId: call.id, token, baseUrl: conn.base_url, expiresAt: call.expires_at,
          request: { method: held.method as string, path: held.path, bodyText: held.bodyText },
        };
      } catch (err) {
        // Nothing was handed out, so nothing was sent.
        if (!finished) {
          await finishDecided(requestId, "failed", { status: "failed", httpStatus: null, reason: "internal_error" });
        }
        throw err;
      }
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
