/**
 * Skill approvals — Supabase store and repository methods.
 *
 * Design: docs/specs/2026-12-31-approval-token-connections.md
 *
 * The tables are service-role only. The caller's own client is used for
 * exactly two things: who they are, and current_team_role for a human admin.
 */

import { createHash } from "node:crypto";
import { ApiError } from "../http-utils.js";
import {
  makeApprovalService, type ApprovalRequestView, type ApprovalStore, type CallerIdentity, type RequestRow,
  type SessionApprovalEvent, type TokenCallRow, type TokenStore,
} from "./service.js";
import { newSigningKey, signApprovalToken } from "./signing-key.js";
import { findVerifiedEmail } from "./verified-email.js";
import { findPlatformUserId } from "./platform-user.js";
import { identityModeOf, readConnectionWrite } from "./validation.js";

type Host = {
  supabase: any;
  serviceRoleClient: (what: string) => Promise<any>;
  currentUserId: () => Promise<string | null>;
  fanoutMessage?: (row: Record<string, unknown>) => Promise<unknown>;
};

const STATUS_LABEL: Record<string, string> = {
  pending: "待审批",
  approved: "已批准，待执行",
  rejected: "已拒绝",
  expired: "已过期",
  stale: "已作废",
  executing: "执行中",
  succeeded: "已成功",
  failed: "未成功",
  unknown: "结果未知",
};

export function skillApprovalContent(request: ApprovalRequestView): string {
  const label = STATUS_LABEL[request.status] ?? request.status;
  const base = `[审批] ${request.actionName || request.actionCode} · ${label}`;
  // The agent's machine sends an approved request, with this command.
  if (request.status === "approved") return `${base} · amuxd approval run ${request.id}`;
  return request.status === "unknown" ? `${base} · 请到业务系统核对` : base;
}

/** Longer than a healthy publish, shorter than the two-minute notice lease. */
const FANOUT_TIMEOUT_MS = 10_000;

/** One message per request and status, so announcing an outcome twice cannot show it twice. */
export function approvalMessageId(requestId: string, status: string): string {
  const h = createHash("sha256").update(`skill-approval:${requestId}:${status}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Throws unless the agents in the session were reached (or there are none to reach). */
async function fanoutToAgents(fanout: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = (await Promise.race([
      fanout,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("fanout timed out")), FANOUT_TIMEOUT_MS);
      }),
    ])) as { agentInbox?: { failed?: unknown } } | undefined;
    if (out?.agentInbox?.failed) throw new Error("the agent inbox was not reached");
  } finally {
    clearTimeout(timer);
  }
}

function rows<T>(res: { data: T | null; error: any }): T {
  if (res.error) throw res.error;
  return res.data as T;
}

function mapConnection(r: any, approverRoleIds: string[] = []) {
  return {
    id: r.id, name: r.name, baseUrl: r.base_url, status: r.status, updatedAt: r.updated_at ?? null,
    identityMode: identityModeOf(r),
    signingKeyId: r.signing_key_id, signingPublicKey: r.signing_public_key, approverRoleIds,
  };
}

function buildApprovals(host: Host) {
  const db = () => host.serviceRoleClient("read or write skill approvals");

  async function callerIdentity(teamId: string): Promise<CallerIdentity> {
    const userId = await host.currentUserId();
    if (!userId) return { userId: null, actorId: null, actorType: null };
    const c = await db();
    const actor = rows<any>(
      await c.from("actors").select("id, actor_type").eq("team_id", teamId).eq("user_id", userId).limit(1).maybeSingle(),
    );
    if (!actor?.id) return { userId, actorId: null, actorType: null };
    if (actor.actor_type === "member") {
      const member = rows<any>(await c.from("members").select("status").eq("id", actor.id).maybeSingle());
      if (member?.status !== "active") return { userId, actorId: null, actorType: null };
    }
    return { userId, actorId: actor.id, actorType: actor.actor_type ?? null };
  }

  async function isTeamAdmin(teamId: string): Promise<boolean> {
    const caller = await callerIdentity(teamId);
    if (!caller.actorId || caller.actorType !== "member") return false;
    const { data, error } = await host.supabase.rpc("current_team_role", { target_team_id: teamId });
    if (error) throw error;
    return data === "owner" || data === "admin";
  }

  /**
   * Connections decide who may write to a business system, so only a
   * person signed in as themselves sets them up. An agent is refused, whoever
   * asked it.
   */
  async function requireHumanAdmin(teamId: string): Promise<string> {
    const caller = await callerIdentity(teamId);
    if (caller.actorType !== "member" || !caller.actorId) {
      throw new ApiError(403, "human_member_required", "only a human member of this team can do this");
    }
    if (!(await isTeamAdmin(teamId))) throw new ApiError(403, "forbidden", "team owner or admin access required");
    return caller.actorId;
  }

  async function getConnectionRow(teamId: string, connectionId: string) {
    const c = await db();
    const row = rows<any>(
      await c.from("approval_connections").select("*").eq("team_id", teamId).eq("id", connectionId).maybeSingle(),
    );
    if (!row) throw new ApiError(404, "not_found", "connection not found");
    return row;
  }

  async function builtinActions(connectionIds: string[]) {
    if (!connectionIds.length) return [];
    const c = await db();
    return rows<any[]>(
      await c.from("approval_actions").select("id, connection_id").in("connection_id", connectionIds).eq("builtin", true),
    ) ?? [];
  }

  /** Approver roles per connection: the `approve` roles of its built-in action. */
  async function approversOf(connectionIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const actions = await builtinActions(connectionIds);
    if (!actions.length) return out;
    const c = await db();
    const grants = rows<any[]>(
      await c.from("approval_action_roles").select("action_id, role_id, ability")
        .in("action_id", actions.map((a) => a.id)).eq("ability", "approve"),
    ) ?? [];
    for (const a of actions) {
      out.set(a.connection_id, grants.filter((g) => g.action_id === a.id).map((g) => g.role_id));
    }
    return out;
  }

  /** Requests waiting on an action were made for the old target or identity mode; a new version voids them. */
  async function bumpActionVersions(connectionId: string, actorId: string) {
    const c = await db();
    const actions = rows<any[]>(await c.from("approval_actions").select("id, version").eq("connection_id", connectionId)) ?? [];
    for (const a of actions) {
      rows(await c.from("approval_actions").update({ version: a.version + 1, updated_by: actorId }).eq("id", a.id).select("id").maybeSingle());
    }
  }

  async function replaceApprovers(actionId: string, approve: string[], actorId: string) {
    const c = await db();
    const res = await c.rpc("approval_replace_action_roles", {
      p_action_id: actionId,
      p_submit: [],
      p_approve: approve,
      p_granted_by: actorId,
    });
    if (res.error) {
      const code = res.error.code;
      if (code === "23514" || code === "23503" || code === "22P02") {
        throw new ApiError(400, "validation_failed", "a role is not in this team's org");
      }
      throw res.error;
    }
  }

  function readRoleIds(body: any, key: string): string[] {
    const v = body?.[key];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      throw new ApiError(400, "validation_failed", `${key} must be an array of role ids`);
    }
    return [...new Set(v as string[])];
  }

  async function approverReason(teamId: string, userId: string, actionId: string) {
    const c = await db();
    return rows<string | null>(
      await c.rpc("approval_member_reason", { p_team_id: teamId, p_user_id: userId, p_action_id: actionId, p_ability: "approve" }),
    );
  }

  const store: ApprovalStore = {
    callerIdentity,
    isTeamAdmin,
    async getAction(actionId) {
      const c = await db();
      return rows<any>(await c.from("approval_actions").select("*").eq("id", actionId).maybeSingle());
    },
    async getConnection(connectionId) {
      const c = await db();
      return rows<any>(await c.from("approval_connections").select("*").eq("id", connectionId).maybeSingle());
    },
    async getConnectionByName(teamId, name) {
      const c = await db();
      return rows<any>(await c.from("approval_connections").select("*").eq("team_id", teamId).eq("name", name).maybeSingle());
    },
    async isActiveMember(teamId, userId) {
      const c = await db();
      const actor = rows<any>(
        await c.from("actors").select("id").eq("team_id", teamId).eq("user_id", userId).eq("actor_type", "member").limit(1).maybeSingle(),
      );
      if (!actor?.id) return false;
      return rows<any>(await c.from("members").select("status").eq("id", actor.id).maybeSingle())?.status === "active";
    },
    approverReason,
    async hasOtherApprover(teamId, actionId, excludeUserId) {
      const c = await db();
      return Boolean(
        rows(await c.rpc("approval_has_other_approver", { p_team_id: teamId, p_action_id: actionId, p_exclude_user_id: excludeUserId })),
      );
    },
    async resolveTrigger(teamId, agentActorId, sessionId, messageId) {
      const c = await db();
      const out = rows<any[]>(
        await c.rpc("approval_resolve_current_turn", {
          p_team_id: teamId, p_agent_actor_id: agentActorId, p_session_id: sessionId, p_message_id: messageId,
        }),
      );
      const r = out?.[0];
      if (!r || r.reason) return { reason: r?.reason ?? "unresolved" };
      return { userId: r.user_id, actorId: r.actor_id };
    },
    async insertRequest(row) {
      const c = await db();
      // Both columns are required and unused; the request itself is in api_request.
      return rows<RequestRow>(await c.from("approval_requests").insert({ ...row, params: {}, before_values: {} }).select("*").single());
    },
    async getRequest(teamId, id) {
      const c = await db();
      return rows<RequestRow | null>(await c.from("approval_requests").select("*").eq("team_id", teamId).eq("id", id).maybeSingle());
    },
    async listRequests(teamId, opts) {
      const c = await db();
      const pageSize = 1000;
      let list: RequestRow[] = [];
      for (let from = 0; ; from += pageSize) {
        let q = c.from("approval_requests").select("*").eq("team_id", teamId);
        if (opts.statuses) q = q.in("status", opts.statuses);
        const page = rows<RequestRow[]>(
          await q.order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, from + pageSize - 1),
        ) ?? [];
        list.push(...page);
        if (page.length < pageSize) break;
      }
      if (opts.requesterUserId || opts.agentActorId) {
        list = list.filter(
          (r) =>
            (opts.agentActorId && r.agent_actor_id === opts.agentActorId) ||
            (opts.requesterUserId && r.requester_user_id === opts.requesterUserId),
        );
      }
      if (opts.approverUserId) {
        const kept: RequestRow[] = [];
        for (const r of list) {
          if ((await approverReason(teamId, opts.approverUserId, r.action_id)) === null) kept.push(r);
        }
        list = kept;
      }
      return list.slice(0, opts.limit);
    },
    async settle(teamId) {
      const c = await db();
      rows(await c.rpc("approval_settle_requests", { p_team_id: teamId }));
    },
    async claim(id, userId, actorId, note) {
      const c = await db();
      return rows<string>(await c.rpc("approval_claim_request", { p_request_id: id, p_user_id: userId, p_actor_id: actorId, p_note: note }));
    },
    async reject(id, userId, actorId, note) {
      const c = await db();
      return rows<string>(await c.rpc("approval_reject", { p_request_id: id, p_user_id: userId, p_actor_id: actorId, p_note: note }));
    },
    async finish(id, status, result) {
      const c = await db();
      return Boolean(rows(await c.rpc("approval_finish", { p_request_id: id, p_status: status, p_result: result })));
    },
    async takeDueNotices(limit) {
      const c = await db();
      return rows<RequestRow[]>(await c.rpc("approval_take_due_request_notices", { p_limit: limit })) ?? [];
    },
    async ackNotice(id) {
      const c = await db();
      rows(await c.rpc("approval_ack_notice", { p_request_id: id }));
    },
  };

  const tokenStore: TokenStore = {
    async verifiedEmail(userId) {
      return findVerifiedEmail(await db(), userId);
    },
    async platformUserId(userId) {
      return findPlatformUserId(await db(), userId);
    },
    async actorName(actorId) {
      const c = await db();
      const actor = rows<any>(await c.from("actors").select("display_name").eq("id", actorId).maybeSingle());
      return typeof actor?.display_name === "string" ? actor.display_name : null;
    },
    async builtinAction(connectionId) {
      const c = await db();
      return rows<any>(
        await c.from("approval_actions").select("*").eq("connection_id", connectionId).eq("builtin", true).maybeSingle(),
      );
    },
    async insertCall(row) {
      const c = await db();
      return rows<TokenCallRow>(await c.from("approval_token_calls").insert(row).select("*").single());
    },
    async getCall(teamId, id) {
      const c = await db();
      return rows<TokenCallRow | null>(
        await c.from("approval_token_calls").select("*").eq("team_id", teamId).eq("id", id).maybeSingle(),
      );
    },
    async reportCall(id, outcome, httpStatus) {
      const c = await db();
      // The filter on `outcome` is what makes a second report change nothing.
      return rows<TokenCallRow | null>(
        await c.from("approval_token_calls")
          .update({ outcome, http_status: httpStatus, reported_at: new Date().toISOString() })
          .eq("id", id).is("outcome", null).select("*").maybeSingle(),
      );
    },
    async takeForAgent(requestId, agentActorId) {
      const c = await db();
      return rows<string>(
        await c.rpc("approval_take_for_agent", { p_request_id: requestId, p_agent_actor_id: agentActorId }),
      );
    },
  };

  async function postSessionEvent(event: SessionApprovalEvent) {
    const c = await db();
    const metadata: Record<string, unknown> = { skill_approval: event.request };
    if (event.wake && event.agentActorId) metadata.mention_actor_ids = [event.agentActorId];
    const id = approvalMessageId(event.request.id, event.request.status);
    const row: Record<string, unknown> = {
      id,
      team_id: event.teamId,
      session_id: event.sessionId,
      sender_actor_id: null,
      kind: "skill_approval",
      content: skillApprovalContent(event.request),
      metadata,
    };
    if (event.triggerMessageId) row.reply_to_message_id = event.triggerMessageId;
    const res = await c.from("messages").insert(row).select("*").single();
    // Already stored by an earlier attempt: send that one out again. Receivers
    // drop a message id they have seen.
    const message = res.error?.code === "23505"
      ? rows<Record<string, unknown>>(
          await c.from("messages").select("*").eq("id", id).eq("session_id", event.sessionId)
            .eq("kind", "skill_approval").single(),
        )
      : rows<Record<string, unknown>>(res);
    const delivered = host.fanoutMessage ? fanoutToAgents(host.fanoutMessage(message)) : Promise.resolve();
    // The caller may not wait for it; a failure must not become an unhandled rejection.
    delivered.catch((err: unknown) => console.error("[approvals] fanout failed:", err));
    return { delivered };
  }

  const service = makeApprovalService({
    store,
    postSessionEvent,
    tokens: {
      store: tokenStore,
      sign: (conn, claims) => signApprovalToken(conn.secret_ciphertext, conn.signing_key_id, claims),
    },
  });

  const repo = {
    async listApprovalConnections(teamId: string) {
      await requireHumanAdmin(teamId);
      const c = await db();
      const list = rows<any[]>(await c.from("approval_connections").select("*").eq("team_id", teamId)) ?? [];
      const approvers = await approversOf(list.map((r) => r.id));
      return list.map((r) => mapConnection(r, approvers.get(r.id)));
    },

    async createApprovalConnection(teamId: string, body: unknown) {
      const actorId = await requireHumanAdmin(teamId);
      const w = readConnectionWrite(body);
      const key = await newSigningKey();
      const c = await db();
      // The database adds the connection's built-in action in the same insert.
      const row = rows<any>(
        await c.from("approval_connections").insert({
          team_id: teamId, name: w.name, base_url: w.baseUrl, mode: "token", status: w.status,
          identity_mode: w.identityMode ?? "email",
          secret_ciphertext: key.sealedPrivateKey, signing_key_id: key.keyId, signing_public_key: key.publicKeyPem,
          created_by: actorId, updated_by: actorId,
        }).select("*").single(),
      );
      return mapConnection(row);
    },

    async updateApprovalConnection(teamId: string, connectionId: string, body: unknown) {
      const actorId = await requireHumanAdmin(teamId);
      const c = await db();
      const existing = await getConnectionRow(teamId, connectionId);
      const w = readConnectionWrite(body);
      // Bump first: a failed bump leaves the old URL; a failed retarget after
      // the bump makes pending requests stale instead of executing the new URL.
      const newMode = w.identityMode !== undefined && w.identityMode !== identityModeOf(existing);
      if (existing.base_url !== w.baseUrl || newMode) await bumpActionVersions(connectionId, actorId);
      const row = rows<any>(
        await c.from("approval_connections").update({
          name: w.name, base_url: w.baseUrl, status: w.status, updated_by: actorId, updated_at: new Date().toISOString(),
          ...(newMode ? { identity_mode: w.identityMode } : {}),
        }).eq("id", connectionId).select("*").single(),
      );
      return mapConnection(row, (await approversOf([connectionId])).get(connectionId));
    },

    /**
     * A new pair replaces the old one at once: tokens signed from here on do
     * not verify until the business system has the new public key.
     */
    async rotateApprovalConnectionKey(teamId: string, connectionId: string) {
      const actorId = await requireHumanAdmin(teamId);
      await getConnectionRow(teamId, connectionId);
      const key = await newSigningKey();
      const c = await db();
      const row = rows<any>(
        await c.from("approval_connections").update({
          secret_ciphertext: key.sealedPrivateKey, signing_key_id: key.keyId, signing_public_key: key.publicKeyPem,
          updated_by: actorId, updated_at: new Date().toISOString(),
        }).eq("id", connectionId).select("*").single(),
      );
      return mapConnection(row, (await approversOf([connectionId])).get(connectionId));
    },

    /** Who may approve a request the business system holds back. */
    async putApprovalConnectionApprovers(teamId: string, connectionId: string, body: unknown) {
      const actorId = await requireHumanAdmin(teamId);
      const conn = await getConnectionRow(teamId, connectionId);
      const roleIds = readRoleIds(body, "roleIds");
      const action = (await builtinActions([connectionId]))[0];
      if (!action) throw new ApiError(409, "approval_connection_unavailable", "this connection is missing its approval action");
      await replaceApprovers(action.id, roleIds, actorId);
      return mapConnection(conn, roleIds);
    },

    listApprovalRequests: (teamId: string, which: "mine" | "to_approve") => service.list(teamId, which),
    getApprovalRequest: (teamId: string, id: string) => service.get(teamId, id),
    approveApprovalRequest: (teamId: string, id: string, body: unknown) => service.approve(teamId, id, body),
    rejectApprovalRequest: (teamId: string, id: string, body: unknown) => service.reject(teamId, id, body),
    issueApprovalToken: (teamId: string, body: unknown) => service.issueToken(teamId, body),
    reportApprovalTokenResult: (teamId: string, callId: string, body: unknown) =>
      service.reportTokenResult(teamId, callId, body),
    takeApprovedRequestToken: (teamId: string, id: string) => service.takeApprovedToken(teamId, id),
  };
  return { service, repo };
}

export const makeApprovalsRepo = (host: Host) => buildApprovals(host).repo;

/** Background job, across teams: never reachable from a request. */
export const deliverDueApprovalNotices = (host: Host) => buildApprovals(host).service.deliverDueNotices();
