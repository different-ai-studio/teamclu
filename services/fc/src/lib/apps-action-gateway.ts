import { resolveActionVisitor, type GateApp, type GateDeps } from "./apps-auth-gate.js";
import { appOrigins } from "./apps-public-host.js";
import { isRateLimited } from "./rate-limit.js";
import { APP_ACTION_SDK_JS } from "./apps-action-sdk.js";

/**
 * The action path on an app's own hostname
 * (`docs/specs/2026-11-29-app-agent-session-design.md` §4.2).
 *
 * A page on a deployed app calls `teamclu.action(name, data)`; the SDK posts
 * here, same origin, with the visitor's app session cookie. This module checks
 * the request, names the visitor, and hands the action to whatever was
 * injected as {@link AppActionsHook}. It knows nothing of sessions or agents —
 * that is TeamClu's side of the hook (infra-decoupling §2: the platform never
 * names a session).
 *
 * Only these exact paths are claimed (D5). Everything else under `/__teamclu/`
 * that is not the login wall's goes to the app as before, and is counted
 * (`logReservedPrefixForward`) to decide later whether the whole prefix can be
 * taken.
 */

export const ACTION_PATH = "/__teamclu/action";
export const SDK_PATH = "/__teamclu/sdk.js";
const RESERVED_PREFIX = "/__teamclu/";

/** Header the SDK sends: a second CSRF barrier beside SameSite=Lax. */
export const ACTION_HEADER = "x-teamclu-action";

const MAX_BODY_BYTES = 64 * 1024;
const NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Per visitor per app, per minute. */
const PER_VISITOR_PER_MINUTE = 20;

export type PostedAction = {
  appEnvironmentId?: string;
  appId: string;
  userId: string;
  userEmail: string;
  name: string;
  data: unknown;
  clientId: string;
  page: string | null;
  pageRevision: string | null;
  gestureAgeMs: number | null;
};

export type PostOutcome = "created" | "duplicate" | "no_main_session" | "agent_disabled" | "daily_cap";

/** TeamClu's side: where an action goes, and how its answer is read. */
export type AppActionsHook = {
  post(action: PostedAction): Promise<{ outcome: PostOutcome; action: { id: string; status: string } | null }>;
  /** The visitor's own action, or null. */
  get(appId: string, actionId: string, userId: string, appEnvironmentId?: string): Promise<Record<string, unknown> | null>;
};

export type ActionGatewayApp = GateApp & {
  customDomain?: string | null;
  customDomainVerifiedAt?: string | null;
};

export type ActionGatewayDeps = GateDeps & {
  actions?: AppActionsHook;
  rateLimited?: (key: string, max: number) => boolean;
};

export function isActionGatewayPath(path: string): boolean {
  return path === SDK_PATH || path === ACTION_PATH || path.startsWith(`${ACTION_PATH}/`);
}

/**
 * One line for every request under `/__teamclu/` that is NOT the gateway's and
 * goes on to the app. FC keeps no access log; this is the only record of
 * whether any app serves something there (spec §6).
 */
export function logReservedPrefixForward(appId: string, path: string, status: number): void {
  if (!path.startsWith(RESERVED_PREFIX)) return;
  console.info("[apps] app_reserved_prefix_forward", { appId, path: path.slice(0, 200), status });
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function problem(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: { code, message, ...extra } }, status);
}

/**
 * The request came from a page of this app: its Origin is one of the app's
 * own, and it carries the SDK's header. SameSite=Lax already keeps the cookie
 * off cross-site POSTs; this is the second barrier, and the one that also
 * covers the GET.
 */
function sameAppRequest(req: Request, app: ActionGatewayApp, env: NodeJS.ProcessEnv): boolean {
  if (req.headers.get(ACTION_HEADER) !== "1") return false;
  const origin = req.headers.get("origin");
  if (!origin) {
    // Browsers omit Origin on same-origin GETs. The header above is what a
    // cross-site page cannot set without a preflight we never answer.
    return req.method === "GET";
  }
  return appOrigins(app, env).some((o) => {
    try {
      return new URL(o).origin === new URL(origin).origin;
    } catch {
      return false;
    }
  });
}

/** Handle one request for an action path. Call only when {@link isActionGatewayPath}. */
export async function handleActionGateway(
  req: Request,
  app: ActionGatewayApp,
  deps: ActionGatewayDeps,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const path = new URL(req.url).pathname;

  if (path === SDK_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") return problem(405, "method_not_allowed", "GET only");
    return new Response(req.method === "HEAD" ? null : APP_ACTION_SDK_JS, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (app.multi && !app.environmentId) return problem(503, "app_environment_unavailable", "Scoped actions unavailable");
  if (!deps.actions) return problem(404, "not_found", "this deployment does not take app actions");
  if (!sameAppRequest(req, app, env)) {
    return problem(403, "cross_origin", "actions are accepted only from this app's own pages");
  }

  if (path === ACTION_PATH) {
    if (req.method !== "POST") return problem(405, "method_not_allowed", "POST only");
    return postAction(req, app, deps);
  }

  const actionId = decodeURIComponent(path.slice(ACTION_PATH.length + 1));
  if (req.method !== "GET") return problem(405, "method_not_allowed", "GET only");
  if (!UUID_RE.test(actionId)) return problem(404, "not_found", "no such action");
  const visitor = await resolveActionVisitor(req, app, deps, "/");
  if (!visitor.identity) return visitorProblem(visitor);
  const action = await deps.actions.get(app.id, actionId, visitor.identity.userId, ...(app.multi ? [app.environmentId] : []));
  if (!action) return problem(404, "not_found", "no such action");
  return json(action);
}

function visitorProblem(visitor: { loginUrl: string | null; denied: string | null }): Response {
  if (visitor.loginUrl) {
    return problem(401, "login_required", "sign in to use this", { loginUrl: visitor.loginUrl });
  }
  if (visitor.denied === "misconfigured") {
    return problem(503, "login_unavailable", "this deployment cannot sign visitors in");
  }
  return problem(403, "not_admitted", "this account may not use this app");
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function optionalString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

async function postAction(req: Request, app: ActionGatewayApp, deps: ActionGatewayDeps): Promise<Response> {
  const body = await readBody(req);
  if (!body) return problem(400, "invalid_body", `a JSON object of at most ${MAX_BODY_BYTES} bytes`);

  if ("appEnvironmentId" in body || "environmentId" in body) return problem(400, "invalid_body", "Host selects the environment");
  const name = typeof body.name === "string" ? body.name : "";
  if (!NAME_RE.test(name)) return problem(400, "invalid_name", "name must match ^[a-z][a-z0-9_.-]{0,63}$");
  const clientId = typeof body.clientId === "string" ? body.clientId : "";
  if (!CLIENT_ID_RE.test(clientId)) return problem(400, "invalid_client_id", "clientId must be 1-128 of [A-Za-z0-9_-]");
  const page = optionalString(body.page, 512);
  const gesture = typeof body.gestureAgeMs === "number" && Number.isFinite(body.gestureAgeMs)
    ? Math.max(0, Math.min(Math.round(body.gestureAgeMs), 2_147_483_647))
    : null;

  // Identity from the cookie only. Whatever the body says about who is
  // acting is ignored (spec §5.5).
  const visitor = await resolveActionVisitor(req, app, deps, page ?? "/");
  if (!visitor.identity) return visitorProblem(visitor);
  const { userId, email } = visitor.identity;

  const limited = deps.rateLimited ?? isRateLimited;
  if (limited(`app-action:${app.environmentId ?? app.id}:${userId}`, PER_VISITOR_PER_MINUTE)) {
    return problem(429, "rate_limited", "too many actions; try again in a minute");
  }

  const { outcome, action } = await deps.actions!.post({
    appId: app.id,
    ...(app.multi && { appEnvironmentId: app.environmentId }),
    userId,
    userEmail: email,
    name,
    data: body.data === undefined ? {} : body.data,
    clientId,
    page,
    pageRevision: optionalString(body.pageRevision, 200),
    gestureAgeMs: gesture,
  });

  switch (outcome) {
    case "created":
    case "duplicate":
      return json({ id: action!.id, status: action!.status }, 202);
    case "no_main_session":
      return problem(409, "no_main_session", "this app has no agent to answer actions");
    case "agent_disabled":
      return problem(409, "agent_disabled", "this app's agent is turned off");
    case "daily_cap":
      return problem(429, "daily_cap", "this app has taken all the actions it may today");
  }
}
