/**
 * An app's main session and its actions, as the people and agents who work
 * on the app see them (`docs/specs/2026-11-29-app-agent-session-design.md`
 * §4.1, §4.4).
 *
 * Caller token throughout: the database functions check the caller's level on
 * the app (`app_agent_enable` / `_disable` need admin, `ack_app_action` needs
 * write), and RLS decides which actions a caller reads. The gateway's side —
 * posting an action as a visitor — is `app-main-session/index.ts`, with the
 * service role.
 */
import { ApiError } from "../http-utils.js";
import { appIso } from "../supabase-repo/shared.js";

const ACTION_STATUSES = ["queued", "delivered", "done", "failed", "expired"] as const;
const ACK_STATUSES = ["delivered", "done", "failed"] as const;
const MAX_REPLY = 4000;
const MAX_RESULT_BYTES = 64 * 1024;

function effectiveStatus(status: string, createdAt: string): string {
  if ((status === "queued" || status === "delivered") && Date.parse(createdAt) < Date.now() - 24 * 3600 * 1000) {
    return "expired";
  }
  return status;
}

function mapMainSession(r: any) {
  return {
    appId: r.app_id,
    sessionId: r.session_id,
    agentActorId: r.agent_actor_id,
    enabled: r.enabled === true,
    dailyActionCap: r.daily_action_cap,
    worktreePath: r.worktree_path ?? null,
    createdAt: appIso(r.created_at)!,
    updatedAt: appIso(r.updated_at)!,
  };
}

function mapAction(r: any) {
  return {
    id: r.id,
    appId: r.app_id,
    sessionId: r.session_id,
    messageId: r.message_id ?? null,
    userId: r.user_id,
    userEmail: r.user_email ?? null,
    name: r.name,
    data: r.data ?? {},
    page: r.page ?? null,
    pageRevision: r.page_revision ?? null,
    deployRevision: r.deploy_revision ?? null,
    gestureAgeMs: r.gesture_age_ms ?? null,
    status: effectiveStatus(r.status, r.created_at),
    reply: r.reply ?? null,
    result: r.result ?? null,
    createdAt: appIso(r.created_at)!,
    finishedAt: appIso(r.finished_at),
  };
}

/** The database's refusals, as the API states them. */
function rpcError(error: any, what: string): ApiError {
  const code = error?.code;
  const message = error?.message ?? what;
  if (code === "42501") return new ApiError(403, "forbidden", message);
  if (code === "P0002") return new ApiError(404, "not_found", message);
  if (code === "22023") return new ApiError(400, "validation_failed", message);
  if (code === "23505") return new ApiError(409, "conflict", message);
  if (code === "55000") return new ApiError(409, "action_finished", message);
  return new ApiError(500, "internal_error", `${what}: ${message}`);
}

const ACTION_COLUMNS =
  "id, app_id, session_id, message_id, user_id, user_email, name, data, page, page_revision, deploy_revision, gesture_age_ms, status, reply, result, created_at, finished_at";

export function makeAppMainSessionRepo(host: { supabase: any }) {
  const { supabase } = host;
  return {
    async getAppMainSession(appId: string) {
      const { data, error } = await supabase
        .from("app_agent_sessions")
        .select("*")
        .eq("app_id", appId)
        .maybeSingle();
      if (error) throw error;
      return data ? mapMainSession(data) : null;
    },

    async enableAppMainSession(
      appId: string,
      input: { sessionId: string; agentActorId: string; worktreePath?: string | null },
    ) {
      const { data, error } = await supabase.rpc("app_agent_enable", {
        p_app_id: appId,
        p_session_id: input.sessionId,
        p_agent_actor_id: input.agentActorId,
        p_worktree_path: input.worktreePath ?? null,
      });
      if (error) throw rpcError(error, "enable the main session");
      return mapMainSession(data);
    },

    async disableAppMainSession(appId: string) {
      const { data, error } = await supabase.rpc("app_agent_disable", { p_app_id: appId });
      if (error) throw rpcError(error, "disable the main session");
      return mapMainSession(data);
    },

    async listAppActions(appId: string, opts: { status?: string | null; limit?: number } = {}) {
      const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
      const status = opts.status ?? null;
      if (status && !(ACTION_STATUSES as readonly string[]).includes(status)) {
        throw new ApiError(400, "validation_failed", `status must be one of: ${ACTION_STATUSES.join(", ")}`);
      }
      let query = supabase.from("app_actions").select(ACTION_COLUMNS).eq("app_id", appId);
      // Expired is computed, not stored: filter the stored states it comes
      // from and sort it out below.
      if (status === "expired" || status === "queued" || status === "delivered") {
        query = query.in("status", status === "expired" ? ["queued", "delivered"] : [status]);
      } else if (status) {
        query = query.eq("status", status);
      }
      const { data, error } = await query.order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      const items = (data ?? []).map(mapAction);
      return { items: status ? items.filter((a: any) => a.status === status) : items };
    },

    async getAppAction(appId: string, actionId: string) {
      const { data, error } = await supabase
        .from("app_actions")
        .select(ACTION_COLUMNS)
        .eq("app_id", appId)
        .eq("id", actionId)
        .maybeSingle();
      if (error) throw error;
      return data ? mapAction(data) : null;
    },

    async ackAppAction(
      appId: string,
      actionId: string,
      input: { status: string; reply?: string | null; result?: unknown },
    ) {
      if (!(ACK_STATUSES as readonly string[]).includes(input.status)) {
        throw new ApiError(400, "validation_failed", `status must be one of: ${ACK_STATUSES.join(", ")}`);
      }
      if (input.reply != null && (typeof input.reply !== "string" || input.reply.length > MAX_REPLY)) {
        throw new ApiError(400, "validation_failed", `reply must be text of at most ${MAX_REPLY} characters`);
      }
      if (input.result !== undefined && JSON.stringify(input.result).length > MAX_RESULT_BYTES) {
        throw new ApiError(400, "validation_failed", `result must be at most ${MAX_RESULT_BYTES} bytes of JSON`);
      }
      const { data, error } = await supabase.rpc("ack_app_action", {
        p_app_id: appId,
        p_action_id: actionId,
        p_status: input.status,
        p_reply: input.reply ?? null,
        p_result: input.result === undefined ? null : input.result,
      });
      if (error) throw rpcError(error, "acknowledge the action");
      return mapAction(data);
    },
  };
}
