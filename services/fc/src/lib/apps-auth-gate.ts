import { CRON_ENTRY_HEADER, redeemCronEntry } from "./app-environments/cron-entry.js";
import { APP_EMBED_TOKEN_HEADER, verifyAppEmbedToken } from "./apps-embed-token.js";
import {
  APP_AUTH_CALLBACK_PATH,
  APP_AUTH_LOGOUT_PATH,
  APP_COOKIE,
  APP_TTL_SECONDS,
  clearSessionCookie,
  consumeAuthCode,
  isWecomPlaceholderEmail,
  type ConsumeWecomAppCode,
  type AppSessionClaims,
  mintAppSession,
  readCookie,
  serializeSessionCookie,
  shouldRenew,
  ticketScope,
  verifyAppSession,
} from "./apps-auth-session.js";
import { esc, page, redirect, safeNext, statusIcon } from "./apps-auth-page.js";
import { appOrigins } from "./apps-public-host.js";
import { resolvePathPolicy, type AuthAudience } from "./apps-auth-paths.js";
import type { EntryBinding } from "./app-environments/entry.js";
import type { ProxyIdentity } from "./apps-vanity.js";

/**
 * The login wall, on the app's own hostname
 * (`docs/specs/2026-09-08-apps-login-and-custom-domain-design.md` §4.2, §4.7).
 *
 * It sits in the proxy, not in the app, and that placement is the entire point:
 * an app's code is generated and rewritten by an agent, so a wall living inside
 * it survives exactly until the next rewrite — while the control panel goes on
 * claiming the app requires a login. Two of the three templates are static file
 * servers that could not host a wall at all.
 *
 * What it does NOT do is run the login. That happens on the central login
 * hostname; this side only verifies a cookie, redeems the one-shot code that
 * hostname issues, and decides whether the visitor is allowed in.
 */

export type GateApp = EntryBinding & {
  functionNamingMode?: string;
  id: string;
  slug: string;
  appCode?: string | null;
  usesAppCodeDomain?: boolean;
  /** `apps.org_id` — the app's tenant org. Null is a misconfigured app. */
  orgId: string | null;
  /** `apps.auth_mode`; only `platform` has a wall. */
  authMode: string | null;
  /** `apps.auth_audience`: `any` | `org`. Unset is read as `org` (fail closed). */
  authAudience: string | null;
  /** `apps.auth_scope`: `all` | `paths`. Anything else behaves as `all`. */
  authScope: string | null;
  /** `apps.auth_rules` — raw, validated on write and read leniently here. */
  authRules: unknown;
  /**
   * The app takes visitor actions (`apps-action-gateway.ts`), so its login
   * callback mints a session even when `authMode` is not `platform`. Its
   * pages stay as open as before; only the action path asks who is there.
   */
  actionLogin?: boolean;
};

export type GateDeps = {
  consumeWecomAppCode?: ConsumeWecomAppCode;
  checkWecomLink?: (userId: string, scope: NonNullable<AppSessionClaims["wecom"]>) => Promise<boolean>;
  /**
   * Live `public.users.id` rows for this auth account with active role bindings
   * in the app org. The row's default `org_id` can differ: team creation and
   * invite flows assign org roles to the account's primary row without
   * creating another tenant row. The binding's `org_id` is authoritative.
   * Returns an empty list when the account has no such binding.
   *
   * Injected because answering it is a control-plane read this module has no
   * business owning.
   */
  resolveRoleIdentities: (userId: string, orgId: string) => Promise<string[]>;
  /**
   * Active role codes across the selected public.users rows (`roles_users` ∩ active `roles`).
   * Used for non-empty `roles` intersection and for legacy `audience: org`
   * (any assignment).
   *
   * `identityIds` are what {@link resolveRoleIdentities} returned — verified
   * `public.users.id` rows, never an unverified auth user id.
   */
  resolveVisitorRoles: (identityIds: string[], orgId: string) => Promise<string[]>;
  env?: NodeJS.ProcessEnv;
  /** False only on a plain-http local box. */
  secureCookies?: boolean;
};

/**
 * Flat, not a discriminated union: this package compiles with `strict: false`,
 * where TypeScript will not narrow a union by its discriminant. See the same
 * note in `apps-login-service.ts`.
 */
export type GateOutcome = {
  /** Non-null: the gateway answered. Return it unchanged, do not proxy. */
  response: Response | null;
  /** Non-null: proxy the request and attach this identity. */
  identity: ProxyIdentity | null;
  /** Non-null: append this `Set-Cookie` to the proxied response. */
  setCookie: string | null;
};

const PROCEED_ANONYMOUS: GateOutcome = { response: null, identity: null, setCookie: null };

const answered = (response: Response): GateOutcome => ({
  response,
  identity: null,
  setCookie: null,
});

/** Paths the gateway owns. Never forwarded, whatever the app's auth mode. */
function isGatewayPath(path: string): boolean {
  return path === APP_AUTH_CALLBACK_PATH || path === APP_AUTH_LOGOUT_PATH;
}

function loginDomain(env: NodeJS.ProcessEnv): string {
  return env.LOGIN_DOMAIN?.trim() ?? "";
}

/**
 * A deployment that cannot run the login flow refuses to serve the app.
 *
 * The tempting alternative — serve it anyway — is exactly the failure this
 * whole feature exists to remove: an app marked as requiring a login, served
 * to the public, with the control panel reporting that it is protected. Fail
 * closed and say why.
 */
function misconfigured(reason: string): Response {
  return page(
    "无法访问",
    `${statusIcon("warn")}<h1>登录未配置</h1><p class="sub">这个应用需要登录，但当前部署无法提供登录服务` +
      `（${esc(reason)}）。请联系管理员。</p>`,
    503,
  );
}

function loginUrl(app: GateApp, origin: string, next: string, env: NodeJS.ProcessEnv): string {
  const params = new URLSearchParams({ app: app.id, r: origin, next });
  return `https://${loginDomain(env)}/?${params.toString()}`;
}

/**
 * The origin this app is being visited on.
 *
 * Chosen FROM the app's registered origins by matching the request's host,
 * never built from the host directly: the value is handed to the login service
 * as `r`, and that service checks it against this same list. Deriving it from
 * the request would drift the moment a scheme or a port differed, and every
 * login would fail the redirect check with a 400.
 *
 * Matching the host matters once a custom domain exists — a visitor who
 * arrived on it must be sent back to it, not to the vanity name, or their
 * session cookie would land on a hostname they are not using.
 */
function currentOrigin(app: GateApp, env: NodeJS.ProcessEnv, host: string): string | null {
  const origins = appOrigins(app, env);
  if (origins.length === 0) return null;
  const name = host.split(":")[0].trim().toLowerCase();
  const match = origins.find((o) => {
    try {
      return new URL(o).hostname === name;
    } catch {
      return false;
    }
  });
  return match ?? (app.environmentId ? null : origins[0]);
}

/**
 * Redeem the one-shot code the login service issued, and turn it into a cookie
 * on this hostname.
 *
 * A visitor who already holds a valid session is let through without touching
 * the code at all — refreshing the callback URL is the ordinary way to arrive
 * here with a spent code, and re-running the login for it would be a loop.
 */
async function handleCallback(
  url: URL,
  req: Request,
  app: GateApp,
  origin: string,
  env: NodeJS.ProcessEnv,
  secure: boolean,
  deps: GateDeps,
): Promise<Response> {
  const next = safeNext(url.searchParams.get("next"));

  const existing = await verifyAppSession(
    readCookie(req.headers.get("cookie"), APP_COOKIE) ?? "",
    app.id,
    app,
  );
  if (existing && await liveWecomSession(existing, deps)) {
    if (app.authorizeEntry && !await app.authorizeEntry(existing.sub)) return environmentDenied();
    return redirect(`${origin}${next}`);
  }

  const claims = await consumeAuthCode(url.searchParams.get("code") ?? "", {
    appId: app.id,
    ...ticketScope(app),
    initialEnvironmentId: app.initialEnvironmentId,
    redirect: origin,
    orgId: app.orgId,
  }, deps.consumeWecomAppCode);
  if (!claims || !(await liveWecomSession(claims, deps))) {
    // Deliberately a page with a link, not an automatic bounce back to the
    // login service. An expired or replayed code that redirected itself could
    // loop forever if the two sides ever disagreed about the signing key; one
    // click costs the visitor nothing and cannot loop.
    return page(
      "登录已失效",
      `${statusIcon("warn")}<h1>登录已失效</h1><p class="sub">这个登录链接已过期或已被使用。</p>` +
        `<a class="btn btn-primary" href="${esc(loginUrl(app, origin, next, env))}">重新登录</a>`,
      400,
    );
  }

  if (app.authorizeEntry && !await app.authorizeEntry(claims.sub)) return environmentDenied();
  const session = await mintAppSession({
    sub: claims.sub,
    email: claims.email,
    appId: app.id,
    ...ticketScope(app),
    wecom: claims.wecom,
  });
  return redirect(`${origin}${next}`, [
    serializeSessionCookie(APP_COOKIE, session.token, APP_TTL_SECONDS, secure),
  ]);
}

/**
 * Clear this app's session, then hand the visitor to the central logout.
 *
 * Both halves are required. Dropping only this cookie would leave the SSO
 * cookie alive, and the next request to this app would be signed straight back
 * in — a logout button that visibly does nothing.
 */
function handleLogout(app: GateApp, origin: string, env: NodeJS.ProcessEnv, secure: boolean): Response {
  const domain = loginDomain(env);
  const target = domain ? `https://${domain}/logout` : `${origin}/`;
  return redirect(target, [clearSessionCookie(APP_COOKIE, secure)]);
}

function environmentDenied(): Response {
  return page("无权访问", `${statusIcon("lock")}<h1>无权访问此应用环境</h1><p class="sub">请联系应用管理员获取访问权限。</p>`, 403);
}

function accessDeniedPage(email: string, missingRole: boolean): Response {
  const message = missingRole
    ? "当前账号没有访问此页面所需的组织角色，请联系管理员。"
    : "当前账号在应用所属组织中没有有效角色，请联系组织管理员获取邀请。";
  return page(
    "无权访问",
    `${statusIcon("lock")}<h1>无权访问</h1>` +
      (email && !isWecomPlaceholderEmail(email) ? `<p class="sub">当前账号：<strong>${esc(email)}</strong></p>` : "") +
      `<p class="sub">${message}</p>` +
      `<form method="post" action="${esc(APP_AUTH_LOGOUT_PATH)}">` +
      `<button class="btn btn-primary" type="submit">换一个账号</button></form>`,
    403,
  );
}

/**
 * Decide what happens to one request for a deployed app.
 *
 * Returns either a response the caller must send back unchanged, or an identity
 * (possibly null) to proxy the request with.
 */
export async function applyAuthGate(
  req: Request,
  app: GateApp,
  deps: GateDeps,
): Promise<GateOutcome> {
  const env = deps.env ?? process.env;
  const secure = deps.secureCookies ?? true;
  const url = new URL(req.url);
  const path = url.pathname;
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || url.host;
  const needsLogin = app.authMode === "platform";

  // The gateway's own paths are claimed even on an app with no wall. Handing
  // them to the app would let a user's route impersonate the callback and mint
  // itself a session cookie.
  if (isGatewayPath(path)) {
    const origin = currentOrigin(app, env, host);
    if (!origin) return answered(misconfigured("未配置应用域名"));
    if (path === APP_AUTH_LOGOUT_PATH) {
      if (app.sessionActive) {
        const session = await verifyAppSession(readCookie(req.headers.get("cookie"), APP_COOKIE) ?? "", app.id, app);
        if (session?.sessionId) await app.sessionActive(session.sessionId, true);
      }
      return answered(handleLogout(app, origin, env, secure));
    }
    if (!needsLogin && !app.actionLogin) return answered(redirect(`${origin}/`));
    if (!loginDomain(env)) return answered(misconfigured("未配置登录域名"));
    return answered(await handleCallback(url, req, app, origin, env, secure, deps));
  }

  if (app.environmentId && !currentOrigin(app, env, host)) return answered(new Response(null, {status:404}));
  if (!needsLogin) return PROCEED_ANONYMOUS;

  const origin = currentOrigin(app, env, host);
  if (!origin) return answered(misconfigured("未配置应用域名"));
  if (!loginDomain(env)) return answered(misconfigured("未配置登录域名"));

  if (app.authorizeEntry && req.headers.has(CRON_ENTRY_HEADER)) {
    if (app.multi && app.environmentId && app.environmentId !== app.initialEnvironmentId && app.consumeCron &&
        await redeemCronEntry(app.id, app.environmentId, req, origin, app.consumeCron)) return PROCEED_ANONYMOUS;
    return answered(environmentDenied());
  }

  // One match, all answers: whether this path is walled, and which
  // audience / roles its own rule asks for. A public path still resolves
  // audience/roles of null, which is what the anonymous branch below wants.
  const policy = resolvePathPolicy(url.pathname, app.authScope, app.authRules);
  const protectedPath = !!app.authorizeEntry || policy.requiresLogin;

  const candidateSession = await verifyAppSession(
    readCookie(req.headers.get("cookie"), APP_COOKIE) ?? "",
    app.id,
    app,
  );
  let session = candidateSession && await liveWecomSession(candidateSession, deps) ? candidateSession : null;
  let usedEmbedToken = false;

  // Side-panel viewer-scoped embed token (#2816): bypasses cross-site SameSite=Lax
  // cookie restrictions while still enforcing live org/role admission below.
  if (!session) {
    const rawEmbed = req.headers.get(APP_EMBED_TOKEN_HEADER);
    if (rawEmbed) {
      const embed = verifyAppEmbedToken(
        rawEmbed,
        { appId: app.id, orgId: app.orgId, path: url.pathname },
        { env },
      );
      if (embed) {
        session = {
          sub: embed.sub,
          email: embed.email,
          appId: app.id,
          expiresAt: embed.exp * 1000,
        };
        usedEmbedToken = true;
      }
    }
  }

  if (session && app.authorizeEntry && !await app.authorizeEntry(session.sub)) {
    return answered(environmentDenied());
  }
  // Admission is decided before it is acted on, because a public path and a
  // protected one need the SAME answer to "may this person be named to the
  // app" — they only differ in what happens when the answer is no.
  const admission = session
    ? await admit(session, app, deps, policy.audience, policy.roles, policy.unreadable)
    : { ok: false, denial: "anonymous" as const, orgId: null };

  if (!protectedPath) {
    // Public path. Anyone may read it; the identity headers still ride along
    // when — and only when — the visitor would have been admitted anyway, so
    // `X-Teamclu-User-Id` keeps exactly one meaning everywhere it appears:
    // this person satisfies every condition for entering this app.
    if (!admission.ok || !session) return PROCEED_ANONYMOUS;
    return {
      response: null,
      identity: { userId: session.sub, email: session.email, orgId: admission.orgId },
      setCookie: await renewalCookie(session, app, secure),
    };
  }

  if (!session) {
    const next = safeNext(`${url.pathname}${url.search}`);
    return answered(redirect(loginUrl(app, origin, next, env)));
  }
  if (admission.denial === "no_app_org") {
    return answered(misconfigured("该应用所属团队未关联组织"));
  }
  if (admission.denial === "wrong_org" || admission.denial === "missing_role") {
    return answered(accessDeniedPage(session.email, admission.denial === "missing_role"));
  }

  return {
    response: null,
    identity: { userId: session.sub, email: session.email, orgId: admission.orgId },
    setCookie: usedEmbedToken ? null : await renewalCookie(session, app, secure),
  };
}

type Admission = {
  ok: boolean;
  denial: "none" | "anonymous" | "wrong_org" | "missing_role" | "no_app_org";
  orgId: string | null;
};

/**
 * Whether a signed-in visitor meets this path's roles / audience.
 *
 * Precedence: explicit path `roles` (including `[]`) → path legacy `audience`
 * → app-level `authAudience` (unset reads as `org`). Empty roles = any
 * authenticated user (skip org / role check). Non-empty roles = intersection
 * with the visitor's active codes in the app org. Legacy `audience: org` =
 * any active `roles_users` row in that org; `audience: any` = allow.
 */
async function admit(
  session: { sub: string; email: string },
  app: GateApp,
  deps: GateDeps,
  pathAudience: AuthAudience | null = null,
  pathRoles: string[] | null = null,
  unreadable = false,
): Promise<Admission> {
  // The fail-safe verdict must not be answered out of `auth_audience`. That
  // column is written as `any` by the current editor (WHO moved into the `/`
  // rule's `roles`), so reading it here turned "I could not parse this path,
  // protect it" into "admit every signed-in visitor" — the widest possible
  // answer reached only by the strictest branch. Require an org role instead,
  // which is what an unset `auth_audience` has always meant.
  if (unreadable) {
    return admitByRoles(session, app, deps, null);
  }
  if (pathRoles !== null) {
    if (pathRoles.length === 0) {
      return { ok: true, denial: "none", orgId: null };
    }
    return admitByRoles(session, app, deps, pathRoles);
  }

  const audience = (pathAudience ?? app.authAudience ?? "org") as string;
  if (audience !== "org") {
    return { ok: true, denial: "none", orgId: null };
  }
  // Legacy org: any active roles_users assignment in the app's org.
  return admitByRoles(session, app, deps, null);
}

/**
 * @param required null = any non-empty role set; otherwise require intersection.
 */
async function admitByRoles(
  session: { sub: string; email: string },
  app: GateApp,
  deps: GateDeps,
  required: string[] | null,
): Promise<Admission> {
  // An app with no org cannot admit anyone under a role check — the lookup has
  // nothing to succeed against. That is a configuration fault (R10), not a
  // rejected visitor, and saying so is what stops an operator from hunting for
  // a permissions bug that is not there.
  if (!app.orgId) return { ok: false, denial: "no_app_org", orgId: null };

  // Resolve verified public.users rows with active bindings in this org
  // before reading its role codes. A role in another org never suffices.
  const identityIds = await deps.resolveRoleIdentities(session.sub, app.orgId);
  if (identityIds.length === 0) return { ok: false, denial: "wrong_org", orgId: null };

  const codes = await deps.resolveVisitorRoles(identityIds, app.orgId);
  if (codes.length === 0) return { ok: false, denial: "wrong_org", orgId: null };
  if (required === null) {
    return { ok: true, denial: "none", orgId: app.orgId };
  }
  const have = new Set(codes);
  if (!required.some((code) => have.has(code))) {
    return { ok: false, denial: "missing_role", orgId: null };
  }
  return { ok: true, denial: "none", orgId: app.orgId };
}

/**
 * Sliding renewal. Without it a session that expires mid-visit bounces the
 * request to the login domain — harmless for a GET, but it turns an in-flight
 * form POST into a GET and loses the body. Renewing while the visitor is active
 * means that only happens to someone who was away for a week.
 */
async function renewalCookie(
  session: AppSessionClaims,
  app: GateApp,
  secure: boolean,
): Promise<string | null> {
  if (!shouldRenew(session.expiresAt)) return null;
  const fresh = await mintAppSession({ ...ticketScope(app), sessionId: session.sessionId, sub: session.sub, email: session.email, appId: app.id, wecom: session.wecom });
  return serializeSessionCookie(APP_COOKIE, fresh.token, APP_TTL_SECONDS, secure);
}

async function liveWecomSession(
  session: Pick<AppSessionClaims, "sub" | "email" | "wecom">,
  deps: GateDeps,
): Promise<boolean> {
  if (!session.wecom?.linkedAt) return true;
  // A pre-upgrade linked session needs a fresh app code with the verified email.
  if (isWecomPlaceholderEmail(session.email)) return false;
  return (await deps.checkWecomLink?.(session.sub, session.wecom).catch(() => false)) === true;
}

/**
 * Who is acting, for the action path (`apps-action-gateway.ts`).
 *
 * Unlike {@link applyAuthGate} this always asks, whatever the app's
 * `authMode`: an action is attributed to a person, so even a public app's
 * action needs one (spec 2026-11-29 D6). What it answers:
 *
 *  - `identity`  the visitor, admitted as the app would admit them;
 *  - `loginUrl`  no session yet — where to send them, returning to `next`;
 *  - `denied`    signed in but not admitted, or the deployment cannot run
 *                the login at all.
 *
 * An app with a wall admits by the policy of the page the action came from,
 * so an action from a staff-only path needs a staff visitor. An app without
 * one admits anyone signed in.
 */
export type ActionVisitor = {
  identity: ProxyIdentity | null;
  loginUrl: string | null;
  denied: "wrong_org" | "missing_role" | "no_app_org" | "misconfigured" | null;
};

export async function resolveActionVisitor(
  req: Request,
  app: GateApp,
  deps: GateDeps,
  pagePath: string,
): Promise<ActionVisitor> {
  const env = deps.env ?? process.env;
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || url.host;
  const origin = currentOrigin(app, env, host);
  if (!origin || !loginDomain(env)) {
    return { identity: null, loginUrl: null, denied: "misconfigured" };
  }

  const session = await verifyAppSession(
    readCookie(req.headers.get("cookie"), APP_COOKIE) ?? "",
    app.id,
    app,
  );
  if (!session || !(await liveWecomSession(session, deps))) {
    return { identity: null, loginUrl: loginUrl(app, origin, safeNext(pagePath), env), denied: null };
  }

  if (app.authorizeEntry && !await app.authorizeEntry(session.sub)) {
    return { identity: null, loginUrl: null, denied: "missing_role" };
  }
  if (app.authMode !== "platform") {
    return { identity: { userId: session.sub, email: session.email, orgId: null }, loginUrl: null, denied: null };
  }

  const policy = resolvePathPolicy(safeNext(pagePath).split("?")[0], app.authScope, app.authRules);
  const admission = await admit(session, app, deps, policy.audience, policy.roles, policy.unreadable);
  if (!admission.ok) {
    const denied = admission.denial === "anonymous" || admission.denial === "none" ? "wrong_org" : admission.denial;
    return { identity: null, loginUrl: null, denied };
  }
  return {
    identity: { userId: session.sub, email: session.email, orgId: admission.orgId },
    loginUrl: null,
    denied: null,
  };
}
