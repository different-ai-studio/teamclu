/**
 * Skill approvals — Supabase store and repository methods.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §5, §7
 *
 * The four tables are service-role only. The caller's own client is used for
 * exactly two things: who they are, and current_team_role for a human admin.
 * An agent may configure only when the human who asked is an active owner or
 * admin; that check reads the trigger person's team_members.role, never the
 * agent's copied current_team_role.
 */

import { createHash } from "node:crypto";
import { ApiError } from "../http-utils.js";
import { open, seal } from "../provisioning/app-secrets.js";
import { testRead } from "./executor.js";
import { readAllowedHosts, sendHttps, type Send } from "./outbound.js";
import {
  makeApprovalService, type ApprovalRequestView, type ApprovalStore, type CallerIdentity, type RequestRow,
  type SessionApprovalEvent, type TokenCallRow, type TokenStore,
} from "./service.js";
import { newSigningKey, signApprovalToken } from "./signing-key.js";
import {
  readActionCode, readActionWrite, readConnectionMode, readConnectionWrite, readReadTest, readRuleWrite,
  readTokenConnectionWrite, stableJson,
} from "./validation.js";

export const APPROVAL_CONNECTION_SECRET_KIND = "approval_connection_secret";

type Host = {
  supabase: any;
  serviceRoleClient: (what: string) => Promise<any>;
  currentUserId: () => Promise<string | null>;
  fanoutMessage?: (row: Record<string, unknown>) => Promise<unknown>;
  send?: Send;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AdminTrigger = { sessionId?: unknown; triggerMessageId?: unknown };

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
  // Approved on a token connection: the agent's machine sends it, with this command.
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

/**
 * A token connection has no credential and no direct calls; those fields stay
 * in its view, empty, so a client written before the mode existed still reads it.
 */
function mapConnection(r: any, approverRoleIds: string[] = []) {
  const shared = { id: r.id, name: r.name, baseUrl: r.base_url, status: r.status, updatedAt: r.updated_at ?? null };
  if (r.mode === "token") {
    return {
      ...shared, mode: "token" as const, authHeader: "", hasSecret: false, directCalls: false,
      signingKeyId: r.signing_key_id, signingPublicKey: r.signing_public_key, approverRoleIds,
    };
  }
  return {
    ...shared, mode: "forward" as const, authHeader: r.auth_header, hasSecret: true,
    directCalls: r.direct_calls === true,
  };
}

const TOKEN_MODE = "this connection signs requests for the agent's machine to send; the cloud does not call it";

function mapAction(r: any, grants: any[]) {
  const mine = grants.filter((g) => g.action_id === r.id);
  return {
    id: r.id, code: r.code, name: r.name, connectionId: r.connection_id,
    kind: r.kind ?? "change", ...(r.kind === "api" ? { match: r.write_request } : {}),
    params: r.params_schema, readRequest: r.read_request, writeRequest: r.write_request,
    version: r.version, status: r.status, updatedAt: r.updated_at ?? null,
    roles: {
      submit: mine.filter((g) => g.ability === "submit").map((g) => g.role_id),
      approve: mine.filter((g) => g.ability === "approve").map((g) => g.role_id),
    },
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

  async function triggerTeamRole(teamId: string, actorId: string): Promise<string | null> {
    const c = await db();
    const row = rows<any>(
      await c.from("team_members").select("role").eq("team_id", teamId).eq("member_id", actorId).limit(1).maybeSingle(),
    );
    return typeof row?.role === "string" ? row.role : null;
  }

  /**
   * Human owner/admin: unchanged. Agent: resolve the person who asked, then
   * require that person to be an active human owner or admin. Returns the
   * authorizing human's actor id (created_by / updated_by / granted_by).
   */
  async function requireAdmin(teamId: string, trigger: AdminTrigger = {}): Promise<string> {
    const caller = await callerIdentity(teamId);
    if (caller.actorType === "member" && caller.actorId) {
      if (!(await isTeamAdmin(teamId))) throw new ApiError(403, "forbidden", "team owner or admin access required");
      return caller.actorId;
    }
    if (caller.actorType !== "agent" || !caller.actorId) {
      throw new ApiError(403, "human_member_required", "only a human member of this team can do this");
    }
    if (typeof trigger.sessionId !== "string" || !UUID_RE.test(trigger.sessionId)) {
      throw new ApiError(400, "validation_failed", "sessionId is required for an agent");
    }
    if (typeof trigger.triggerMessageId !== "string" || !UUID_RE.test(trigger.triggerMessageId)) {
      throw new ApiError(400, "validation_failed", "triggerMessageId is required for an agent");
    }
    const resolved = await store.resolveTrigger(teamId, caller.actorId, trigger.sessionId, trigger.triggerMessageId);
    if ("reason" in resolved) {
      throw new ApiError(403, "requester_unresolved", "cannot tell who asked for this", { details: { reason: resolved.reason } });
    }
    if (!(await store.isActiveMember(teamId, resolved.userId))) {
      throw new ApiError(403, "forbidden", "the person who asked is not an active member of this team");
    }
    const role = await triggerTeamRole(teamId, resolved.actorId);
    if (role !== "owner" && role !== "admin") {
      throw new ApiError(403, "forbidden", "team owner or admin access required");
    }
    return resolved.actorId;
  }

  /**
   * Token connections decide who may write to a business system, so only a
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

  async function getTokenConnectionRow(teamId: string, connectionId: string) {
    const row = await getConnectionRow(teamId, connectionId);
    if (row.mode !== "token") throw new ApiError(400, "validation_failed", "only a token connection has a signing key and approvers");
    return row;
  }

  async function builtinActions(connectionIds: string[]) {
    if (!connectionIds.length) return [];
    const c = await db();
    return rows<any[]>(
      await c.from("approval_actions").select("id, connection_id").in("connection_id", connectionIds).eq("builtin", true),
    ) ?? [];
  }

  /** Approver roles per token connection: the `approve` roles of its built-in action. */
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

  /** Requests waiting on an action were made for the old target; a new version voids them. */
  async function bumpActionVersions(connectionId: string, actorId: string) {
    const c = await db();
    const actions = rows<any[]>(await c.from("approval_actions").select("id, version").eq("connection_id", connectionId)) ?? [];
    for (const a of actions) {
      rows(await c.from("approval_actions").update({ version: a.version + 1, updated_by: actorId }).eq("id", a.id).select("id").maybeSingle());
    }
  }

  async function replaceRoles(actionId: string, submit: string[], approve: string[], actorId: string) {
    const c = await db();
    const res = await c.rpc("approval_replace_action_roles", {
      p_action_id: actionId,
      p_submit: submit,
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

  async function getActionRow(teamId: string, code: string) {
    const c = await db();
    return rows<any>(await c.from("approval_actions").select("*").eq("team_id", teamId).eq("code", code).maybeSingle());
  }

  async function memberReason(teamId: string, userId: string, actionId: string, ability: "submit" | "approve") {
    const c = await db();
    return rows<string | null>(
      await c.rpc("approval_member_reason", { p_team_id: teamId, p_user_id: userId, p_action_id: actionId, p_ability: ability }),
    );
  }

  const store: ApprovalStore = {
    callerIdentity,
    isTeamAdmin,
    getActionByCode: (teamId, code) => getActionRow(teamId, code),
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
    async listActiveActions(connectionId) {
      const c = await db();
      return rows<any[]>(
        await c.from("approval_actions").select("*").eq("connection_id", connectionId).eq("status", "active"),
      ) ?? [];
    },
    async isActiveMember(teamId, userId) {
      const c = await db();
      const actor = rows<any>(
        await c.from("actors").select("id").eq("team_id", teamId).eq("user_id", userId).eq("actor_type", "member").limit(1).maybeSingle(),
      );
      if (!actor?.id) return false;
      return rows<any>(await c.from("members").select("status").eq("id", actor.id).maybeSingle())?.status === "active";
    },
    memberReason,
    async hasOtherApprover(teamId, actionId, excludeUserId) {
      const c = await db();
      return Boolean(
        rows(await c.rpc("approval_has_other_approver", { p_team_id: teamId, p_action_id: actionId, p_exclude_user_id: excludeUserId })),
      );
    },
    async resolveTrigger(teamId, agentActorId, sessionId, messageId) {
      const c = await db();
      const out = rows<any[]>(
        await c.rpc("approval_resolve_trigger", {
          p_team_id: teamId, p_agent_actor_id: agentActorId, p_session_id: sessionId, p_message_id: messageId,
        }),
      );
      const r = out?.[0];
      if (!r || r.reason) return { reason: r?.reason ?? "unresolved" };
      return { userId: r.user_id, actorId: r.actor_id };
    },
    async insertRequest(row) {
      const c = await db();
      return rows<RequestRow>(await c.from("approval_requests").insert(row).select("*").single());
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
      if (opts.excludeRequesterUserId) {
        list = list.filter((r) => r.requester_user_id !== opts.excludeRequesterUserId);
      }
      if (opts.approverUserId) {
        const kept: RequestRow[] = [];
        for (const r of list) {
          if ((await memberReason(teamId, opts.approverUserId, r.action_id, "approve")) === null) kept.push(r);
        }
        list = kept;
      }
      return list.slice(0, opts.limit);
    },
    async settle(teamId) {
      const c = await db();
      rows(await c.rpc("approval_settle", { p_team_id: teamId }));
    },
    async claim(id, userId, actorId, note) {
      const c = await db();
      return rows<string>(await c.rpc("approval_claim_execution", { p_request_id: id, p_user_id: userId, p_actor_id: actorId, p_note: note }));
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
      return rows<RequestRow[]>(await c.rpc("approval_take_due_notices", { p_limit: limit })) ?? [];
    },
    async ackNotice(id) {
      const c = await db();
      rows(await c.rpc("approval_ack_notice", { p_request_id: id }));
    },
  };

  const tokenStore: TokenStore = {
    async verifiedEmail(userId) {
      const c = await db();
      return rows<string | null>(await c.rpc("approval_requester_email", { p_user_id: userId })) || null;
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

  const send: Send = host.send ?? ((req) => sendHttps(req, { allowedHosts: readAllowedHosts() }));
  const service = makeApprovalService({
    store,
    send,
    openSecret: (ct) => open(APPROVAL_CONNECTION_SECRET_KIND, ct),
    postSessionEvent,
    tokens: {
      store: tokenStore,
      sign: (conn, claims) => signApprovalToken(conn.secret_ciphertext, conn.signing_key_id ?? "", claims),
    },
  });

  const repo = {
    async listApprovalConnections(teamId: string, trigger: AdminTrigger = {}) {
      await requireAdmin(teamId, trigger);
      const c = await db();
      const list = rows<any[]>(await c.from("approval_connections").select("*").eq("team_id", teamId)) ?? [];
      const approvers = await approversOf(list.filter((r) => r.mode === "token").map((r) => r.id));
      return list.map((r) => mapConnection(r, approvers.get(r.id)));
    },

    async createApprovalConnection(teamId: string, body: unknown) {
      if (readConnectionMode(body) === "token") {
        const actorId = await requireHumanAdmin(teamId);
        const w = readTokenConnectionWrite(body);
        const key = await newSigningKey();
        const c = await db();
        // The database adds the connection's built-in action in the same insert.
        const row = rows<any>(
          await c.from("approval_connections").insert({
            team_id: teamId, name: w.name, base_url: w.baseUrl, mode: "token", status: w.status,
            secret_ciphertext: key.sealedPrivateKey, signing_key_id: key.keyId, signing_public_key: key.publicKeyPem,
            direct_calls: false, created_by: actorId, updated_by: actorId,
          }).select("*").single(),
        );
        return mapConnection(row);
      }
      const actorId = await requireAdmin(teamId, (body ?? {}) as AdminTrigger);
      const w = readConnectionWrite(body, { requireSecret: true });
      const c = await db();
      const row = rows<any>(
        await c.from("approval_connections").insert({
          team_id: teamId, name: w.name, base_url: w.baseUrl, auth_header: w.authHeader,
          secret_ciphertext: seal(APPROVAL_CONNECTION_SECRET_KIND, w.secret!), status: w.status,
          direct_calls: w.directCalls ?? false, created_by: actorId, updated_by: actorId,
        }).select("*").single(),
      );
      return mapConnection(row);
    },

    async updateApprovalConnection(teamId: string, connectionId: string, body: unknown) {
      const actorId = await requireAdmin(teamId, (body ?? {}) as AdminTrigger);
      const c = await db();
      const existing = await getConnectionRow(teamId, connectionId);
      const mode = readConnectionMode(body);
      if (mode && mode !== (existing.mode ?? "forward")) {
        throw new ApiError(400, "validation_failed", "a connection cannot change its mode; create a new one");
      }
      if (existing.mode === "token") {
        await requireHumanAdmin(teamId);
        const w = readTokenConnectionWrite(body);
        if (existing.base_url !== w.baseUrl) await bumpActionVersions(connectionId, actorId);
        const row = rows<any>(
          await c.from("approval_connections").update({
            name: w.name, base_url: w.baseUrl, status: w.status, updated_by: actorId, updated_at: new Date().toISOString(),
          }).eq("id", connectionId).select("*").single(),
        );
        return mapConnection(row, (await approversOf([connectionId])).get(connectionId));
      }
      const w = readConnectionWrite(body, { requireSecret: false });
      const targetChanged = existing.base_url !== w.baseUrl || existing.auth_header !== w.authHeader;
      if (targetChanged && !w.secret) {
        throw new ApiError(400, "validation_failed", "secret is required when baseUrl or authHeader changes");
      }
      const patch: Record<string, unknown> = {
        name: w.name, base_url: w.baseUrl, auth_header: w.authHeader, status: w.status,
        updated_by: actorId, updated_at: new Date().toISOString(),
      };
      if (w.directCalls !== null) patch.direct_calls = w.directCalls;
      if (w.secret) patch.secret_ciphertext = seal(APPROVAL_CONNECTION_SECRET_KIND, w.secret);
      // Bump first: a failed bump leaves the old URL; a failed retarget after
      // the bump makes pending requests stale instead of executing the new URL.
      if (targetChanged) await bumpActionVersions(connectionId, actorId);
      const row = rows<any>(await c.from("approval_connections").update(patch).eq("id", connectionId).select("*").single());
      return mapConnection(row);
    },

    /**
     * A new pair replaces the old one at once: tokens signed from here on do
     * not verify until the business system has the new public key.
     */
    async rotateApprovalConnectionKey(teamId: string, connectionId: string) {
      const actorId = await requireHumanAdmin(teamId);
      await getTokenConnectionRow(teamId, connectionId);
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
      const conn = await getTokenConnectionRow(teamId, connectionId);
      const roleIds = readRoleIds(body, "roleIds");
      const action = (await builtinActions([connectionId]))[0];
      if (!action) throw new ApiError(409, "approval_connection_unavailable", "this connection is missing its approval action");
      await replaceRoles(action.id, [], roleIds, actorId);
      return mapConnection(conn, roleIds);
    },

    async listApprovalActions(teamId: string) {
      const caller = await callerIdentity(teamId);
      if (!caller.actorId) throw new ApiError(403, "forbidden", "not a member of this team");
      const c = await db();
      // A token connection's built-in action is part of the connection, not a rule to list.
      const actions = (rows<any[]>(await c.from("approval_actions").select("*").eq("team_id", teamId)) ?? [])
        .filter((a) => a.builtin !== true);
      const grants = actions.length
        ? rows<any[]>(await c.from("approval_action_roles").select("*").in("action_id", actions.map((a) => a.id))) ?? []
        : [];
      return actions.map((a) => mapAction(a, grants));
    },

    async testApprovalRead(teamId: string, body: unknown) {
      await requireAdmin(teamId, (body ?? {}) as AdminTrigger);
      const t = readReadTest(body);
      if (t.connection) {
        const { baseUrl, authHeader, secret } = t.connection;
        return testRead(send, { baseUrl, authHeader, secret: secret! }, t.readRequest, t.params);
      }
      const conn = await store.getConnection(t.connectionId!);
      if (!conn || conn.team_id !== teamId) throw new ApiError(404, "not_found", "connection not found");
      if (conn.status !== "active") {
        throw new ApiError(409, "approval_connection_unavailable", "the business connection is not available");
      }
      if (conn.mode === "token") throw new ApiError(409, "approval_connection_token_mode", TOKEN_MODE);
      return testRead(
        send,
        { baseUrl: conn.base_url, authHeader: conn.auth_header, secret: open(APPROVAL_CONNECTION_SECRET_KIND, conn.secret_ciphertext) },
        t.readRequest,
        t.params,
      );
    },

    async putApprovalAction(teamId: string, rawCode: string, body: unknown) {
      const actorId = await requireAdmin(teamId, (body ?? {}) as AdminTrigger);
      const code = readActionCode(rawCode);
      const raw = (body ?? {}) as Record<string, unknown>;
      const kind = raw.kind === "api" ? "api" : "change";
      const w = kind === "api"
        ? (({ match, ...rule }) => ({ ...rule, params: [], readRequest: {}, writeRequest: match }))(readRuleWrite(raw))
        : readActionWrite(body);
      const c = await db();
      const fields = {
        name: w.name, params_schema: w.params, connection_id: w.connectionId, kind,
        read_request: w.readRequest, write_request: w.writeRequest, status: w.status, updated_by: actorId,
      };
      const existing = await getActionRow(teamId, code);
      if (existing?.builtin) {
        throw new ApiError(400, "validation_failed", "this action belongs to a token connection; change the connection instead");
      }
      if (existing && (existing.kind ?? "change") !== kind) {
        throw new ApiError(400, "validation_failed", "an action cannot change its kind");
      }
      const conn = await store.getConnection(w.connectionId);
      if (conn?.team_id === teamId && conn.mode === "token") {
        throw new ApiError(400, "validation_failed",
          "a token connection takes no actions or rules; the business system decides which requests need approval");
      }
      let row;
      if (!existing) {
        row = rows<any>(
          await c.from("approval_actions").insert({ team_id: teamId, code, created_by: actorId, ...fields }).select("*").single(),
        );
      } else {
        const executionChanged =
          stableJson([existing.params_schema, existing.connection_id, existing.read_request, existing.write_request]) !==
          stableJson([w.params, w.connectionId, w.readRequest, w.writeRequest]);
        row = rows<any>(
          await c.from("approval_actions").update({
            ...fields,
            version: executionChanged ? existing.version + 1 : existing.version,
            updated_at: new Date().toISOString(),
          }).eq("id", existing.id).select("*").single(),
        );
      }
      return mapAction(row, []);
    },

    async putApprovalActionRoles(teamId: string, rawCode: string, body: any) {
      const actorId = await requireAdmin(teamId, (body ?? {}) as AdminTrigger);
      const action = await getActionRow(teamId, readActionCode(rawCode));
      if (!action) throw new ApiError(404, "not_found", "approval action not found");
      if (action.builtin) {
        throw new ApiError(400, "validation_failed", "this action belongs to a token connection; set the approvers on the connection");
      }
      const submit = readRoleIds(body, "submit");
      const approve = readRoleIds(body, "approve");
      const grants = [
        ...submit.map((role_id) => ({ action_id: action.id, role_id, ability: "submit", granted_by: actorId })),
        ...approve.map((role_id) => ({ action_id: action.id, role_id, ability: "approve", granted_by: actorId })),
      ];
      await replaceRoles(action.id, submit, approve, actorId);
      return mapAction(action, grants);
    },

    submitApprovalRequest: (teamId: string, body: unknown) => service.submit(teamId, body),
    submitApprovalCall: (teamId: string, body: unknown) => service.call(teamId, body),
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
