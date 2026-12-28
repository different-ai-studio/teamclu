import type { AppActionsHook, PostOutcome } from "../apps-action-gateway.js";

/**
 * TeamClu's side of app actions
 * (`docs/specs/2026-11-29-app-agent-session-design.md` §3–§4.3).
 *
 * The gateway (`apps-action-gateway.ts`) names a visitor and hands their
 * action to {@link makeAppActionsHook}; this module turns it into a row in
 * `amux.app_actions` and an `app_action` message in the app's main session,
 * and wakes the answering agent through its inbox. It is the only place in FC
 * that knows an app has a session — the platform modules see a hook.
 *
 * Service role throughout: a visitor holds an app cookie, not a Cloud API
 * token, so there is no bearer to scope RLS with. The database functions
 * (`post_app_action`, `get_app_action_for_visitor`) are executable by the
 * service role alone and do their own checks.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any;

const POST_OUTCOMES: readonly PostOutcome[] = ["created", "duplicate", "no_main_session", "agent_disabled", "daily_cap"];

export function makeAppActionsHook(deps: {
  getClient: () => Client;
  /** Deliver a freshly written message to the agents in its session. */
  publishInbox: (message: Record<string, unknown>) => Promise<unknown>;
}): AppActionsHook {
  return {
    async post(action) {
      const { data, error } = await deps.getClient().rpc(action.appEnvironmentId ? "scoped_post_app_action" : "post_app_action", {
        ...(action.appEnvironmentId && { p_environment: action.appEnvironmentId }),
        p_app_id: action.appId,
        p_user_id: action.userId,
        p_user_email: action.userEmail,
        p_name: action.name,
        p_data: action.data ?? {},
        p_client_id: action.clientId,
        p_page: action.page,
        p_page_revision: action.pageRevision,
        p_gesture_age_ms: action.gestureAgeMs,
      });
      if (error) throw new Error(`post_app_action failed: ${error.message}`);
      const row = Array.isArray(data) ? data[0] : data;
      const outcome = POST_OUTCOMES.includes(row?.outcome) ? (row.outcome as PostOutcome) : null;
      if (!outcome) throw new Error(`post_app_action answered an unknown outcome: ${String(row?.outcome)}`);

      if (outcome === "created" && row.message) {
        // Delivery failures are logged, not thrown: the row is written, and
        // the daemon's reconcile on connect is the backstop (push-dispatch.ts).
        deps.publishInbox(row.message).catch((err: unknown) => {
          console.error("[app-actions] inbox publish failed", {
            appId: action.appId,
            messageId: row.message?.id,
            error: String(err),
          });
        });
      }
      const a = row.action;
      return {
        outcome,
        action: a ? { id: String(a.id), status: String(a.status) } : null,
      };
    },

    async get(appId, actionId, userId, environmentId) {
      const { data, error } = await deps.getClient().rpc(environmentId ? "scoped_get_app_action_for_visitor" : "get_app_action_for_visitor", {
        ...(environmentId && { p_environment: environmentId }),
        p_app_id: appId,
        p_action_id: actionId,
        p_user_id: userId,
      });
      if (error) throw new Error(`get_app_action_for_visitor failed: ${error.message}`);
      return data ?? null;
    },
  };
}

/**
 * Whether an app takes actions, i.e. has an enabled main session.
 *
 * Read on every request to an app host (through {@link withActionLogin}), so
 * it is cached briefly. A failed read answers false and is logged: a
 * deployment whose database predates `app_agent_sessions` must keep serving
 * apps exactly as before — code shipped ahead of its migration may not take
 * every app host down with it.
 */
const ACTION_LOGIN_TTL_MS = 30_000;
const ACTION_LOGIN_CACHE_MAX = 5_000;

export function makeActionLoginReader(getClient: () => Client): (appId: string, environmentId?: string) => Promise<boolean> {
  const cache = new Map<string, { value: boolean; expiresAt: number }>();
  return async (appId: string, environmentId?: string) => {
    const now = Date.now();
    const hit = environmentId ? undefined : cache.get(appId);
    if (hit && hit.expiresAt > now) return hit.value;
    let value = false;
    try {
      const query = getClient()
        .from("app_agent_sessions")
        .select("enabled")
        .eq("app_id", appId);
      const { data, error } = await (environmentId ? query.eq("environment_id", environmentId) : query).maybeSingle();
      if (error) throw new Error(error.message);
      value = data?.enabled === true;
    } catch (err) {
      console.warn("[app-actions] action-login read failed; treating the app as taking no actions", {
        appId,
        error: String(err),
      });
    }
    if (environmentId) return value;
    if (cache.size >= ACTION_LOGIN_CACHE_MAX) cache.clear();
    cache.set(appId, { value, expiresAt: now + ACTION_LOGIN_TTL_MS });
    return value;
  };
}

/** Decorate an app lookup with `actionLogin`. */
export function withActionLogin<A extends { id: string; multi?: boolean; environmentId?: string }, Args extends unknown[]>(
  lookup: (...args: Args) => Promise<A | null>,
  read: (appId: string, environmentId?: string) => Promise<boolean>,
): (...args: Args) => Promise<(A & { actionLogin: boolean }) | null> {
  return async (...args: Args) => {
    const app = await lookup(...args);
    if (!app) return null;
    return { ...app, actionLogin: await read(app.id, app.multi ? app.environmentId : undefined) };
  };
}
