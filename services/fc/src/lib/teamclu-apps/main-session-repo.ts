import type { AppEnvironmentRepository } from "../repository-contract.js";
type Scope = Pick<AppEnvironmentRepository,"actionScope">;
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
import { runtimeIdentity } from "../app-environments/runtime-auth.js";
import { APP_ACTION_TOKEN_KIND } from "../provisioning/app-secrets.js";
import { appIso } from "../supabase-repo/shared.js";

const ACTION_STATUSES = ["queued", "delivered", "done", "failed", "expired"] as const;
const ACK_STATUSES = ["delivered", "done", "failed"] as const;
const MAX_REPLY = 4000;
const MAX_RESULT_BYTES = 64 * 1024;

// Server actions (spec §11): same limits as a page action.
const SERVER_ACTION_NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SERVER_ACTION_CLIENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SERVER_ACTION_DATA_BYTES = 60 * 1024;
const MAX_SUBJECT = 200;
const SERVER_POST_OUTCOMES = [
  "created",
  "duplicate",
  "no_main_session",
  "agent_disabled",
  "server_actions_off",
  "daily_cap",
] as const;
type ServerPostOutcome = (typeof SERVER_POST_OUTCOMES)[number];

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
    serverActionsEnabled: r.server_actions_enabled === true,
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
    origin: r.origin === "server" ? "server" : "page",
    userId: r.user_id ?? null,
    subjectRef: r.subject_ref ?? null,
    subjectLabel: r.subject_label ?? null,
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
  "id, app_id, session_id, message_id, origin, user_id, user_email, subject_ref, subject_label, name, data, page, page_revision, deploy_revision, gesture_age_ms, status, reply, result, created_at, finished_at";

function optionalSubject(value: unknown, field: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > MAX_SUBJECT) {
    throw new ApiError(400, "invalid_subject", `${field} must be text of at most ${MAX_SUBJECT} characters`);
  }
  return value;
}

export function makeAppMainSessionRepo(host: {
  supabase: any;
  /** Deliver a freshly written message to the agents in its session. */
  publishAgentInbox?: (message: Record<string, unknown>) => Promise<unknown>;
}) {
  const { supabase, publishAgentInbox } = host;

  /**
   * The whole gate for the server-action routes, which run on a service-role
   * repository behind `auth: "app-token"` that authenticates nothing. One
   * failure shape for a wrong token and an unknown app, and no token in any
   * error or log.
   */
  async function assertActionToken(appId: string, token: string, appEnvironmentId?: string) {
    const identity = await runtimeIdentity(supabase, appId, APP_ACTION_TOKEN_KIND, token, appEnvironmentId);
    if (!identity) {
      throw new ApiError(401, "unauthorized", "app action token is not valid");
    }
    return identity.multi ? identity.environmentId : null;
  }

  function scoped(query: any, id?: string | null) {
    return id ? query.eq("environment_id", id) : query;
  }

  function rpc(id: string | null | undefined, name: string, args: object) {
    return id ? supabase.rpc("scoped_" + name, { ...args, p_environment: id }) : supabase.rpc(name, args);
  }

  return {
    async getAppMainSession(this: Scope, appId: string) {
      const { data, error } = await scoped(supabase
        .from("app_agent_sessions")
        .select("*")
        .eq("app_id", appId), await this.actionScope(appId, "read"))
        .maybeSingle();
      if (error) throw error;
      return data ? mapMainSession(data) : null;
    },

    async enableAppMainSession(
      this: Scope,
      appId: string,
      input: { sessionId: string; agentActorId: string; worktreePath?: string | null },
    ) {
      const { data, error } = await rpc(await this.actionScope(appId, "admin"), "app_agent_enable", {
        p_app_id: appId,
        p_session_id: input.sessionId,
        p_agent_actor_id: input.agentActorId,
        p_worktree_path: input.worktreePath ?? null,
      });
      if (error) throw rpcError(error, "enable the main session");
      return mapMainSession(data);
    },

    async disableAppMainSession(this: Scope, appId: string) {
      const { data, error } = await rpc(await this.actionScope(appId, "admin"), "app_agent_disable", { p_app_id: appId });
      if (error) throw rpcError(error, "disable the main session");
      return mapMainSession(data);
    },

    async setAppServerActions(this: Scope, appId: string, enabled: boolean) {
      const { data, error } = await rpc(await this.actionScope(appId, "admin"), "app_agent_set_server_actions", {
        p_app_id: appId,
        p_enabled: enabled,
      });
      if (error) throw rpcError(error, "change server actions");
      return mapMainSession(data);
    },

    /**
     * An app's backend posts an action (spec §11). The token is the app's
     * deployment, not a visitor; `subject` is what the app declares and
     * nothing verifies it.
     */
    async postAppServerAction(
      appId: string,
      token: string,
      input: { name?: unknown; data?: unknown; clientId?: unknown; subject?: unknown },
      appEnvironmentId?: string,
    ): Promise<{ outcome: ServerPostOutcome; action: { id: string; status: string } | null }> {
      const id = await assertActionToken(appId, token, appEnvironmentId);
      const name = typeof input.name === "string" ? input.name : "";
      if (!SERVER_ACTION_NAME_RE.test(name)) {
        throw new ApiError(400, "invalid_name", "name must match ^[a-z][a-z0-9_.-]{0,63}$");
      }
      const clientId = typeof input.clientId === "string" ? input.clientId : "";
      if (!SERVER_ACTION_CLIENT_ID_RE.test(clientId)) {
        throw new ApiError(400, "invalid_client_id", "clientId must be 1-128 of [A-Za-z0-9_.:-]");
      }
      const data = input.data === undefined ? {} : input.data;
      if (JSON.stringify(data).length > MAX_SERVER_ACTION_DATA_BYTES) {
        throw new ApiError(400, "invalid_body", `data must be at most ${MAX_SERVER_ACTION_DATA_BYTES} bytes of JSON`);
      }
      const subject = input.subject && typeof input.subject === "object" ? (input.subject as Record<string, unknown>) : {};
      const { data: rows, error } = await rpc(id, "post_app_server_action", {
        p_app_id: appId,
        p_name: name,
        p_data: data,
        p_client_id: clientId,
        p_subject_ref: optionalSubject(subject.ref, "subject.ref"),
        p_subject_label: optionalSubject(subject.label, "subject.label"),
      });
      if (error) throw rpcError(error, "post the server action");
      const row = Array.isArray(rows) ? rows[0] : rows;
      const outcome = (SERVER_POST_OUTCOMES as readonly string[]).includes(row?.outcome)
        ? (row.outcome as ServerPostOutcome)
        : null;
      if (!outcome) {
        throw new ApiError(500, "internal_error", `post_app_server_action answered an unknown outcome: ${String(row?.outcome)}`);
      }
      if (outcome === "created" && row.message && publishAgentInbox) {
        // Logged, not thrown: the row is written, and the daemon's reconcile
        // on connect is the backstop (push-dispatch.ts).
        publishAgentInbox(row.message).catch((err: unknown) => {
          console.error("[app-actions] inbox publish failed", {
            appId,
            messageId: row.message?.id,
            error: String(err),
          });
        });
      }
      const a = row.action;
      return { outcome, action: a ? { id: String(a.id), status: String(a.status) } : null };
    },

    async getAppServerAction(appId: string, token: string, actionId: string, appEnvironmentId?: string) {
      const id = await assertActionToken(appId, token, appEnvironmentId);
      const { data, error } = await rpc(id, "get_app_server_action", {
        p_app_id: appId,
        p_action_id: actionId,
      });
      if (error) throw rpcError(error, "read the server action");
      return data ?? null;
    },

    async listAppActions(this: Scope, appId: string, opts: { status?: string | null; limit?: number } = {}) {
      const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
      const status = opts.status ?? null;
      if (status && !(ACTION_STATUSES as readonly string[]).includes(status)) {
        throw new ApiError(400, "validation_failed", `status must be one of: ${ACTION_STATUSES.join(", ")}`);
      }
      let query = scoped(supabase.from("app_actions").select(ACTION_COLUMNS).eq("app_id", appId), await this.actionScope(appId, "write"));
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

    async getAppAction(this: Scope, appId: string, actionId: string) {
      const { data, error } = await scoped(supabase
        .from("app_actions")
        .select(ACTION_COLUMNS)
        .eq("app_id", appId)
        .eq("id", actionId), await this.actionScope(appId, "write"))
        .maybeSingle();
      if (error) throw error;
      return data ? mapAction(data) : null;
    },

    async ackAppAction(
      this: Scope,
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
      const { data, error } = await rpc(await this.actionScope(appId, "write"), "ack_app_action", {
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
