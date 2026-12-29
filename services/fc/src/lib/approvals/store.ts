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
import { makeApprovalService, type ApprovalRequestView, type ApprovalStore, type CallerIdentity, type RequestRow, type SessionApprovalEvent } from "./service.js";
import { readActionCode, readActionWrite, readConnectionWrite, readReadTest, readRuleWrite, stableJson } from "./validation.js";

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

function mapConnection(r: any) {
  return {
    id: r.id, name: r.name, baseUrl: r.base_url, authHeader: r.auth_header,
    hasSecret: true, status: r.status, directCalls: r.direct_calls === true, updatedAt: r.updated_at ?? null,
  };
}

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
  });

  const repo = {
    async listApprovalConnections(teamId: string, trigger: AdminTrigger = {}) {
      await requireAdmin(teamId, trigger);
      const c = await db();
      return (rows<any[]>(await c.from("approval_connections").select("*").eq("team_id", teamId)) ?? []).map(mapConnection);
    },

    async createApprovalConnection(teamId: string, body: unknown) {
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
      const w = readConnectionWrite(body, { requireSecret: false });
      const c = await db();
      const existing = rows<any>(
        await c.from("approval_connections").select("*").eq("team_id", teamId).eq("id", connectionId).maybeSingle(),
      );
      if (!existing) throw new ApiError(404, "not_found", "connection not found");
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
      if (targetChanged) {
        const actions = rows<any[]>(await c.from("approval_actions").select("id, version").eq("connection_id", connectionId)) ?? [];
        for (const a of actions) {
          rows(await c.from("approval_actions").update({ version: a.version + 1, updated_by: actorId }).eq("id", a.id).select("id").maybeSingle());
        }
      }
      const row = rows<any>(await c.from("approval_connections").update(patch).eq("id", connectionId).select("*").single());
      return mapConnection(row);
    },

    async listApprovalActions(teamId: string) {
      const caller = await callerIdentity(teamId);
      if (!caller.actorId) throw new ApiError(403, "forbidden", "not a member of this team");
      const c = await db();
      const actions = rows<any[]>(await c.from("approval_actions").select("*").eq("team_id", teamId)) ?? [];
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
      if (existing && (existing.kind ?? "change") !== kind) {
        throw new ApiError(400, "validation_failed", "an action cannot change its kind");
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
      const read = (k: string): string[] => {
        const v = body?.[k];
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
          throw new ApiError(400, "validation_failed", `${k} must be an array of role ids`);
        }
        return [...new Set(v as string[])];
      };
      const submit = read("submit");
      const approve = read("approve");
      const c = await db();
      const grants = [
        ...submit.map((role_id) => ({ action_id: action.id, role_id, ability: "submit", granted_by: actorId })),
        ...approve.map((role_id) => ({ action_id: action.id, role_id, ability: "approve", granted_by: actorId })),
      ];
      const res = await c.rpc("approval_replace_action_roles", {
        p_action_id: action.id,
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
      return mapAction(action, grants);
    },

    submitApprovalRequest: (teamId: string, body: unknown) => service.submit(teamId, body),
    submitApprovalCall: (teamId: string, body: unknown) => service.call(teamId, body),
    listApprovalRequests: (teamId: string, which: "mine" | "to_approve") => service.list(teamId, which),
    getApprovalRequest: (teamId: string, id: string) => service.get(teamId, id),
    approveApprovalRequest: (teamId: string, id: string, body: unknown) => service.approve(teamId, id, body),
    rejectApprovalRequest: (teamId: string, id: string, body: unknown) => service.reject(teamId, id, body),
  };
  return { service, repo };
}

export const makeApprovalsRepo = (host: Host) => buildApprovals(host).repo;

/** Background job, across teams: never reachable from a request. */
export const deliverDueApprovalNotices = (host: Host) => buildApprovals(host).service.deliverDueNotices();
