import type { StageOneManagementConfig } from "./lib/app-api/stage-one.js";
import type { AppCopyTick } from "./lib/app-copy/runtime.js";
import type { WecomAppFlow } from "./lib/sso/wecom-app-flow.js";
import { wecomDomainVerifyBody } from "./lib/sso/domain-verify.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { parseCorsOrigins, resolveCorsAllowOrigin } from "./lib/cors-origin.js";
import { registerAllRoutes } from "./lib/routes/index.js";
import { createHonoRouterAdapter } from "./lib/hono-adapter.js";
import { isRateLimited, resolveClientIp } from "./lib/rate-limit.js";
import { handleSyncRequest } from "./lib/legacy-sync.js";
import * as admin from "./lib/admin-handlers.js";
import { denialHeader, originDenial } from "./lib/app-api/origin-health.js";
import { isInternalPath } from "./lib/app-api/internal-path.js";
import { httpsRedirect, isServable, namespaceReservation, proxyToApp, type LookupVanityApp } from "./lib/apps-vanity.js";
import { appOrigins, appsFcRouteDomain, parseAppPublicHost } from "./lib/apps-public-host.js";
import { handleLoginRequest, isLoginHost, type LookupLoginApp, type LoginServiceDeps } from "./lib/apps-login-service.js";
import { privateFcTriggerUrl, usesPrivateFcOrigin, classifyOriginEndpoint, readAppsOriginAuthConfig, type OriginAuthConfig } from "./lib/apps-origin-auth.js";
import { verifyAppPrivateOrigin } from "./lib/provisioning/app-runtime-info.js";
import { appsRegion } from "./lib/app-platform/region.js";
import { infraEnv } from "./lib/app-platform/infra.js";
import { applyAuthGate, type GateDeps } from "./lib/apps-auth-gate.js";
import {
  handleActionGateway,
  isActionGatewayPath,
  logReservedPrefixForward,
  type AppActionsHook,
} from "./lib/apps-action-gateway.js";
import { makeTraefikDynamicEndpoint, type ListTraefikCustomDomains } from "./lib/apps-traefik-provider.js";
import { renderJoinLinkPage } from "./lib/join-link-page.js";
import { renderLoginHandoffPage } from "./lib/login-handoff-page.js";
import { DEFAULT_DESKTOP_DOWNLOAD_URL } from "./lib/routes/config.js";
import { requestOrigin } from "./lib/team-llm-defaults.js";
import { renderDeviceLoginPage } from "./lib/device-login-page.js";
import { normalizeDeviceLoginServer } from "./lib/device-login.js";

export type AppDeps = {
  /** Trusted deployment override for tests; undefined reads process.env, null disables. */
  stageOneManagement?: StageOneManagementConfig | null;
  /** App-copy discovery and enqueue require a configured background worker. */
  appCopyAvailable?: () => boolean;
  appCopyTick?: AppCopyTick;
  createRepository: (args: { accessToken: string }) => unknown;
  createAuthRepository: () => unknown;
  createSystemRepository?: () => unknown | Promise<unknown>;
  /** Resolves a vanity app host to its row; injected so tests need no database. */
  lookupVanityApp?: LookupVanityApp;
  /** Resolves an app id for the central login service; same injection reason. */
  lookupLoginApp?: LookupLoginApp;
  wecomApps?: () => WecomAppFlow | null;
  /**
   * Resolves the visitor's identity row in the app's tenant org, for role /
   * legacy-org checks.
   *
   * Absent, every org-/role-gated app denies every visitor rather than
   * opening — fail closed, because the alternative is serving a page that was
   * marked as staff-only to whoever asks.
   */
  resolveRoleIdentities?: GateDeps["resolveRoleIdentities"];
  /** The visitor's identity in an app's org, for the login service. */
  resolveTenantIdentity?: LoginServiceDeps["resolveTenantIdentity"];
  /**
   * Active role codes for a tenant identity. Absent, role / legacy-org checks
   * see an empty set (deny).
   */
  resolveVisitorRoles?: GateDeps["resolveVisitorRoles"];
  /**
   * Verified custom domains for Traefik's HTTP provider (belayo). Absent, the
   * endpoint is not registered at all.
   */
  listTraefikCustomDomains?: ListTraefikCustomDomains;
  /**
   * Where visitor actions (`/__teamclu/action` on an app host) go. Absent,
   * the action path answers 404 and the SDK still loads.
   */
  appActions?: AppActionsHook;
};

/**
 * The scheme the BROWSER used, which is not the scheme of the connection to
 * this process: behind Caddy that hop is plain http, so trusting the request
 * URL would mark every cookie non-Secure.
 */
function forwardedProto(c: { req: { header: (n: string) => string | undefined; url: string } }): string {
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  try {
    return new URL(c.req.url).protocol.replace(":", "");
  } catch {
    return "http";
  }
}

function sendLegacy(_c: any, r: { statusCode: number; headers?: Record<string, string>; body: string }) {
  return new Response(r.body, {
    status: r.statusCode,
    headers: { "Content-Type": "application/json", ...(r.headers || {}) },
  });
}

/**
 * The hostname the caller actually asked for.
 *
 * `Host` alone is not enough on every deploy target. Behind Caddy (self-host)
 * the node server sees the real Host, but on Alibaba Function Compute the
 * request is reconstructed from the trigger event by `hono/aws-lambda`, which
 * builds the URL from `requestContext.domainName` and carries headers
 * separately — so an app served through the `*.<APPS_PUBLIC_DOMAIN>` custom
 * domain arrived with a Host that did not parse, the middleware fell through,
 * and every vanity URL answered the API's own "Route not found" instead of the
 * app. `/internal/caddy/ask`, which takes the name as a query parameter, kept
 * working the whole time — which is what proved the parser and the lookup were
 * fine and the input was not.
 *
 * Order: the forwarding header a proxy sets, then Host, then the request URL
 * the adapter composed. `requestOrigin` in team-llm-defaults.ts reads the first
 * two for the same reason; the URL is the one that survives the Lambda-shaped
 * event.
 */
function vanityRequestHost(c: { req: { header: (n: string) => string | undefined; url: string } }): string | undefined {
  const forwarded = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  const host = c.req.header("host")?.trim();
  if (host) return host;
  try {
    return new URL(c.req.url).host;
  } catch {
    return undefined;
  }
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // This route belongs exclusively to the private mTLS listener.
  app.all("/internal/app-gateway/authorize", c => c.notFound());

  // This untrusted marker can only narrow routing. It grants no permissions.
  const appsOnly = "x-teamclu-apps-only";
  app.use("*", async (c, next) => {
    if (c.req.header(appsOnly) === "1" && /^\/internal(?:\/|$)/i.test(c.req.path)) return c.notFound();
    return next();
  });

  // --- Deployed apps on their own hostnames -------------------------------
  //
  // Both blocks below are registered FIRST, ahead of CORS and the rate limiter,
  // because these requests are not Cloud API traffic at all: the response
  // belongs to a visitor's browser, and adding our CORS headers or counting a
  // page load against an API budget would both be wrong.

  // The central login service owns one hostname outright: it renders the login
  // page and holds the SSO cookie. Returning null from the handler lets the
  // request fall through, so /healthz still answers on this hostname too.
  if (deps.lookupLoginApp) {
    const lookupApp = deps.lookupLoginApp;
    app.use("*", async (c, next) => {
      if (!isLoginHost(vanityRequestHost(c))) return next();
      const res = await handleLoginRequest(c.req.raw, {
        lookupApp,
        wecomApps: deps.wecomApps?.(),
        createAuthRepository: deps.createAuthRepository,
        resolveTenantIdentity: deps.resolveTenantIdentity,
        secureCookies: forwardedProto(c) === "https",
      });
      return res ?? (c.req.header(appsOnly) === "1" ? c.notFound() : next());
    });
  }

  // Traefik's HTTP provider on belayo polls this for the routers of verified
  // custom domains — the Traefik counterpart of Caddy's ask gate below. It is
  // registered ahead of the vanity middleware so a poll never pays for a host
  // lookup, and ahead of CORS and the rate limiter like everything here. The
  // token check and the "never an empty 200 on failure" rule live in
  // apps-traefik-provider.ts.
  if (deps.listTraefikCustomDomains) {
    const serveTraefik = makeTraefikDynamicEndpoint({ listDomains: deps.listTraefikCustomDomains });
    app.get("/internal/traefik/dynamic", async (c) => {
      const result = await serveTraefik(c.req.header("authorization"));
      return c.json(result.body as Record<string, unknown>, result.status);
    });
  }

  // Caddy sends every `*.<APPS_PUBLIC_DOMAIN>` request here (it cannot know an
  // app's Function Compute URL — the trigger hostname carries a random suffix),
  // and asks this same service whether a hostname deserves a certificate.
  if (deps.lookupVanityApp) {
    const lookup = deps.lookupVanityApp;

    // Caddy's on-demand TLS gate. Answer 200 only for a hostname that really
    // maps to an app; anything else must 404 so Caddy declines the handshake
    // instead of requesting a certificate for it.
    app.get("/internal/caddy/ask", async (c) => {
      const domain = c.req.query("domain") ?? "";
      if (!domain) return c.text("no domain", 404);
      // The lookup answers for both shapes now — a vanity hostname, and a
      // custom domain whose ownership has been VERIFIED. An unverified one
      // resolves to nothing here, which is what keeps this from becoming an
      // open certificate-minting endpoint for any name pointed at the box.
      const found = await lookup(domain);
      return found ? c.text("ok", 200) : c.text("no such app", 404);
    });

    app.use("*", async (c, next) => {
      const host = vanityRequestHost(c);
      if (!host) return next();
      // Every request reaches this, including the Cloud API's own — a custom
      // domain cannot be recognised by parsing, only by asking. The lookup
      // caches misses for exactly that reason; see apps-vanity.ts.
      let target;
      try {
        target = await lookup(host);
      } catch (err) {
        // A vanity-shaped host's failure is real and must surface: answering
        // "no such app" would make a database blip look exactly like a deleted
        // app. Any OTHER host is probably not an app at all — most are the
        // API's own — and a lookup failure there must not take the API down
        // with it, which is what would happen on a deployment with no Supabase
        // configured now that this runs for every request.
        if (c.req.header(appsOnly) === "1") return c.text("app unavailable", 503);
        if (parseAppPublicHost(host)) throw err;
        return next();
      }
      if (!target) {
        // A vanity-shaped hostname with no app behind it is a real 404 for
        // that name. Anything else is simply not an app host, and belongs to
        // the API below.
        return parseAppPublicHost(host) ? c.text("no such app", 404) : next();
      }
      if (c.req.header(appsOnly) === "1" && !appOrigins(target).includes("https://" + host)) {
        return c.notFound();
      }
      // An app that exists but has never deployed is a real app with nothing
      // to serve yet — say so, rather than proxying to null.
      if (!isServable(target)) {
        if (["uninstalling", "uninstall_failed", "uninstalled"].includes(target.fcStatus ?? "")) {
          c.header("Cache-Control", "no-store");
          return c.text("应用尚未上线或已下线", 503);
        }
        return c.text("app is not deployed yet", 404);
      }
      // Internal requests must be denied at ingress, before either redirect.
      const path = new URL(c.req.url).pathname;
      const reserved = namespaceReservation(target);
      if (isInternalPath(path)) {
        try {
          if (await reserved(target.id)) {
            const headers = new Headers({ "cache-control": "no-store" });
            if (c.req.method === "GET" && path === "/internal/api/health" && target.environmentId) {
              headers.set(denialHeader, originDenial(target.id, target.environmentId));
            }
            return new Response(null, { status: 404, headers });
          }
        } catch {
          return new Response(null, { status: 503 });
        }
      }
      // After the lookup, so an HTTP link to a hostname that is not an app
      // still gets its 404 rather than a redirect to an HTTPS 404.
      const toHttps = httpsRedirect(c.req.raw, host!);
      if (toHttps) return toHttps;

      // The action path (spec 2026-11-29 §4.2). Ahead of the wall because it
      // names the visitor itself, whatever the app's auth mode: an action is
      // attributed to a person even on a public app.
      if (isActionGatewayPath(path)) {
        return handleActionGateway(c.req.raw, target, {
          checkWecomLink: async (userId, scope) => (await deps.wecomApps?.()?.checkLink?.(userId, scope)) ?? false,
          resolveRoleIdentities: deps.resolveRoleIdentities ?? (async () => []),
          resolveVisitorRoles: deps.resolveVisitorRoles ?? (async () => []),
          secureCookies: forwardedProto(c) === "https",
          actions: deps.appActions,
        });
      }

      // The login wall. It runs before the proxy so an app that requires a
      // login cannot be reached by any request the gate has not seen — which is
      // the whole reason the wall lives here and not in the app's own code.
      //
      // And AFTER the HTTPS redirect above: a session cookie must never be set
      // on a plain-HTTP response, and the redirect is what guarantees the
      // login round trip happens over TLS.
      const gate = await applyAuthGate(c.req.raw, target, {
        consumeWecomAppCode: async (jti, expiresAt, scope) =>
          (await deps.wecomApps?.()?.consumeAppCode(jti, expiresAt, scope)) ?? false,
        checkWecomLink: async (userId, scope) => (await deps.wecomApps?.()?.checkLink?.(userId, scope)) ?? false,
        resolveRoleIdentities: deps.resolveRoleIdentities ?? (async () => []),
        resolveVisitorRoles: deps.resolveVisitorRoles ?? (async () => []),
        secureCookies: forwardedProto(c) === "https",
      });
      if (gate.response) return gate.response;

      const originTarget = { appId: target.id,
        ...(target.environmentId && target.environmentId !== target.initialEnvironmentId && {originEnvironmentId:target.environmentId}), slug: target.slug, appCode: target.appCode, environmentCode: target.environmentCode, functionNamingMode: target.functionNamingMode };
      let origin: { target: typeof originTarget; config: OriginAuthConfig; verifiedPrivateRegion?: string } | undefined;
      try {
        // The account the app lives in decides its route domain and region;
        // an app stored under a profile this deployment lost fails closed here.
        const infra = infraEnv(target.infraProfile);
        const region = appsRegion(infra);
        const privateEndpoint = usesPrivateFcOrigin() && privateFcTriggerUrl(target.fcEndpoint, region);
        if (privateEndpoint) {
          const config = readAppsOriginAuthConfig(infra);
          await verifyAppPrivateOrigin(privateEndpoint, { ...originTarget, fcFunctionName: target.fcFunctionName }, config, region, target.infraProfile);
          origin = { target: originTarget, config, verifiedPrivateRegion: region };
        } else if (classifyOriginEndpoint(target.fcEndpoint, originTarget, appsFcRouteDomain(infra)) === "protected") {
          // Loaded only after authorization and only for managed HTTP/HTTPS origins.
          // Missing keys fail closed for these origins without blocking API startup.
          origin = { target: originTarget, config: readAppsOriginAuthConfig(infra) };
        }
      } catch {
        return c.text("app origin is unavailable", 503);
      }
      if (target.multi && !origin) return c.text("app origin is unavailable", 503);
      const res = await proxyToApp(c.req.raw, target.fcEndpoint, fetch, gate.identity, origin, target.id, reserved);
      // Only a denial before the login wall may carry ingress evidence.
      res.headers.delete(denialHeader);
      logReservedPrefixForward(target.id, path, res.status);
      // Sliding renewal rides along on whatever the app answered.
      if (gate.setCookie) res.headers.append("Set-Cookie", gate.setCookie);
      return res;
    });
  }

  // Includes lookup misses and processes without Apps handlers installed.
  app.use("*", async (c, next) => c.req.header(appsOnly) === "1" ? c.notFound() : next());

  // CORS: Hono owns it entirely via middleware. Caddy (self-host) and Traefik
  // (belayo) are transparent proxies that do NOT add CORS headers (see
  // deploy/self-host/caddy/Caddyfile).
  app.use("*", cors({
    // Policy lives in lib/cors-origin.ts (Tauri, localhost dev servers,
    // chrome-extension, plus CORS_ORIGINS). Returning null makes hono omit
    // Access-Control-Allow-Origin, which is how a browser origin is refused.
    // CORS_ORIGINS is read per request so tests and hot reconfiguration work.
    origin: (origin) => resolveCorsAllowOrigin(origin, parseCorsOrigins(process.env.CORS_ORIGINS)),
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type", "X-Request-Id", "Idempotency-Key", "X-Webhook-Secret"],
    maxAge: 86400,
  }));

  // Container liveness/readiness probe — no DB access.
  app.get("/healthz", (c) => c.json({ ok: true }));

  // WeCom's domain-ownership file (lib/sso/domain-verify.ts). Root path, since
  // that is where the provider console looks; allowlisted codes only.
  app.get("/:file{WW_verify_[A-Za-z0-9]+\\.txt}", (c) => {
    const body = wecomDomainVerifyBody(c.req.param("file"), process.env);
    return body === null ? c.notFound() : c.text(body);
  });

  // /v1 business routes — registered through the adapter so routes/*.ts are unchanged.
  const v1Router = createHonoRouterAdapter(app, deps);
  registerAllRoutes(v1Router as any, deps.appCopyAvailable, deps.appCopyTick, deps.stageOneManagement);

  // Public join page — registered before the non-v1 limiter so a WeChat group
  // that shares one address cannot 429 the HTML itself. /join/ is also skipped
  // in the predicate so a later reorder cannot put the page back under it.
  app.get("/join/:token", async (c) => {
    const token = c.req.param("token");
    const repo = deps.createAuthRepository() as {
      previewJoinLink: (token: string) => Promise<{
        teamName: string;
        inviterDisplayName: string;
        expiresAt: string | null;
        status: string;
      }>;
    };
    try {
      const preview = await repo.previewJoinLink(token);
      return c.html(renderJoinLinkPage({ ...preview, token }), 200, { "Cache-Control": "no-store" });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404) {
        return c.html(
          renderJoinLinkPage({ status: "invalid", token, teamName: "", inviterDisplayName: "", expiresAt: null }),
          404,
          { "Cache-Control": "no-store" },
        );
      }
      throw err;
    }
  });

  // Public partner login handoff landing page — read-only, never consumes code.
  // Attempts to open `teamclu://login?code=...` and offers a copy-paste fallback.
  app.get("/login/:code", async (c) => {
    const code = c.req.param("code");
    const downloadUrl = process.env.DESKTOP_DOWNLOAD_URL?.trim() || DEFAULT_DESKTOP_DOWNLOAD_URL;
    const repo = deps.createAuthRepository() as {
      ssoService?: () => {
        previewHandoff: (args: { code: string; requestOrigin?: string | null }) => Promise<{
          orgName: string;
          displayName: string;
          deeplink: string;
          willProvisionOrg: boolean;
        }>;
      } | null;
    };
    const ssoSvc = repo.ssoService?.();
    if (!ssoSvc) {
      return c.html(renderLoginHandoffPage({ status: "invalid", downloadUrl }), 404, {
        "Cache-Control": "no-store",
      });
    }
    try {
      const preview = await ssoSvc.previewHandoff({
        code,
        requestOrigin: requestOrigin((name) => c.req.header(name)),
      });
      return c.html(
        renderLoginHandoffPage({
          status: "active",
          orgName: preview.orgName,
          displayName: preview.displayName,
          deeplink: preview.deeplink,
          willProvisionOrg: preview.willProvisionOrg,
          downloadUrl,
        }),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (err) {
      const apiErr = err as { statusCode?: number; code?: string };
      if (apiErr.statusCode === 410 && apiErr.code === "handoff_used") {
        return c.html(renderLoginHandoffPage({ status: "used", downloadUrl }), 410, {
          "Cache-Control": "no-store",
        });
      }
      if (apiErr.statusCode === 410 && apiErr.code === "handoff_expired") {
        return c.html(renderLoginHandoffPage({ status: "expired", downloadUrl }), 410, {
          "Cache-Control": "no-store",
        });
      }
      if (apiErr.statusCode === 404 || apiErr.statusCode === 400 || apiErr.statusCode === 501) {
        return c.html(renderLoginHandoffPage({ status: "invalid", downloadUrl }), 404, {
          "Cache-Control": "no-store",
        });
      }
      throw err;
    }
  });

  // Device-login QR landing page (#2322): what WeChat / the system camera open
  // when they scan the desktop's sign-in QR code. Never claims the code.
  app.get("/device-login", (c) => {
    const queryServer = normalizeDeviceLoginServer(c.req.query("server"));
    const origin = requestOrigin((name) => c.req.header(name));
    const page = renderDeviceLoginPage({
      code: c.req.query("code") ?? null,
      server: queryServer ?? origin,
      userAgent: c.req.header("user-agent"),
    });
    return c.html(page.html, page.status as 200 | 404, { "Cache-Control": "no-store" });
  });

  // Rate limit everything that is NOT /v1 (mirrors old index.ts). /sync/* is
  // exempt: it is the JWT-authenticated OSS-sync data plane, and one sync tick
  // issues several requests (manifest pages + batch endpoints) — team members
  // behind a shared NAT would exhaust a per-IP budget and starve each other.
  // The limiter exists to shield the unauthenticated admin endpoints
  // (/register, /token, …), which stay covered.
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (
      !(url.pathname.startsWith("/v1/") ||
        url.pathname === "/v1" ||
        url.pathname.startsWith("/join/") ||
        url.pathname.startsWith("/sync/"))
    ) {
      const { ip, source } = resolveClientIp((n) => c.req.header(n));
      // The FC gateway forwards NO client-IP header at all (verified on the
      // deployed function: only accept/host/user-agent/x-forwarded-proto
      // arrive), so every real client lands in the fallback. Key it per path —
      // not one global bucket — and give it a wider budget: it is shared by
      // ALL users of that endpoint, and 10/min global was tight enough to
      // starve legitimate onboarding bursts. 60/min still stops naive
      // brute-force loops.
      const key = ip ?? `unknown:${url.pathname}`;
      const max = ip ? 10 : 60;
      if (isRateLimited(key, max)) {
        const extra = ip === null
          ? ` headers=${[...c.req.raw.headers.keys()].join(",")}`
          : "";
        console.log(`[rate-limit] 429 key=${key} source=${source} path=${url.pathname}${extra}`);
        return c.json({ error: "Too many requests" }, 429);
      }
    }
    await next();
  });

  // Legacy /sync/* (manifest, upload/*, download, delete, versions)
  // Mounted under /v1/sync/* so a gateway that basicauth-gates the bare
  // /sync* prefix (Shopee test) can't block JWT-authed sync ticks. The /v1
  // mount is stripped before dispatch so the spec names (/sync/manifest, …)
  // stay the switch keys — handler and log tests need no path changes.
  app.all("/v1/sync/*", async (c) => {
    const url = new URL(c.req.url);
    const headers = Object.fromEntries(c.req.raw.headers);
    let body: any = {};
    if (c.req.method === "GET") {
      // The only GET endpoint (/sync/versions) carries its params in the query
      // string; mirror the old syncGetQueryToBody() so teamId/path survive.
      url.searchParams.forEach((v, k) => { body[k] = v; });
    } else {
      const t = await c.req.text();
      // A body that does not parse is the caller's mistake; unguarded it
      // reached onError and answered 500.
      if (t) { try { body = JSON.parse(t); } catch { return c.json({ error: "Invalid JSON body" }, 400); } }
    }
    const r = await handleSyncRequest({ path: url.pathname.replace(/^\/v1\/sync/, "/sync"), httpMethod: c.req.method, headers, body });
    return sendLegacy(c, r);
  });

  app.post("/push/dispatch", async (c) => {
    const headers = Object.fromEntries(c.req.raw.headers);
    const t = await c.req.text();
    let body: any = {};
    if (t) { try { body = JSON.parse(t); } catch { return c.json({ error: "Invalid JSON body" }, 400); } }
    return sendLegacy(c, await admin.handlePushDispatch(headers, body));
  });

  // Unknown route -> 404 in the existing error envelope.
  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: "Route not found", requestId: c.req.header("x-request-id") ?? "" } }, 404),
  );

  app.onError((err, c) => {
    console.error("[fc] unhandled:", (err as any)?.message, (err as any)?.name);
    return c.json({ error: "Internal server error" }, 500);
  });

  return app;
}
