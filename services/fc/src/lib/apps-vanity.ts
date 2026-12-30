import { createHash } from "node:crypto";
import { resolvePathPolicy } from "./apps-auth-paths.js";
import { CRON_ENTRY_HEADER } from "./app-environments/cron-entry.js";
import { type EntryBinding, servingEntry, readEntryRows } from "./app-environments/entry.js";
import { APP_COOKIE, isWecomPlaceholderEmail } from "./apps-auth-session.js";
import { readFunctionNamingMode, type FunctionNamingMode } from "./apps-function-identity.js";
import { privateFcTriggerUrl, classifyOriginEndpoint, signOriginToken, ORIGIN_VERSION_HEADER, type OriginAuthConfig, type OriginTarget } from "./apps-origin-auth.js";
import { appOrigins, appCodeStorageCandidates, appPublicUrl, parseAppPublicHost } from "./apps-public-host.js";

/**
 * Serving active code domains and legacy slug/id aliases under APPS_PUBLIC_DOMAIN.
 *
 * Two halves, both driven by the request's Host:
 *
 *   * `ask`   — Caddy asks before completing a TLS handshake for a hostname it
 *               has no certificate for. Answering 404 for unknown names is the
 *               only thing standing between on-demand issuance and an open
 *               cert-minting endpoint: anyone can point a request at this box,
 *               and Let's Encrypt's rate limit is per REGISTERED domain, shared
 *               with api/supabase/mqtt on the same name.
 *   * `proxy` — forward the request to that app's Function Compute trigger.
 *
 * The lookup deliberately does NOT go through the request-scoped repository:
 * both halves are unauthenticated by nature (a browser hitting a public page,
 * and Caddy itself), so there is no bearer token to scope RLS with. It reads
 * the control-plane database directly, like the cron and push paths do.
 */
export interface VanityApp extends EntryBinding {
  id: string;
  slug: string;
  appCode?: string | null;
  functionNamingMode?: FunctionNamingMode;
  usesAppCodeDomain?: boolean;
  fcEndpoint: string | null;
  fcFunctionName?: string | null;
  fcStatus: string | null;
  /** `apps.infra_profile`: which cloud account serves it (null = default). */
  infraProfile?: string | null;
  /**
   * `apps.org_id` — the app's tenant org, read straight off the row.
   *
   * Was resolved through the team (`teams.oid`) until 20260923200000 made this
   * column the live tenant pointer. One read instead of two, and the same
   * value the login page narrows its account picker by — the gate and the
   * login page disagreeing about an app's tenant is the bug that change fixed.
   */
  orgId: string | null;
  /** `apps.auth_mode`. `platform` is the only value with a login wall. */
  authMode: string | null;
  /** `apps.auth_audience`: `any` | `org`. Only read when authMode is platform. */
  authAudience: string | null;
  /** `apps.auth_scope`: `all` | `paths`. Baseline for the path rules below. */
  authScope: string | null;
  /** `apps.auth_rules` — raw jsonb. The gate reads it leniently, on purpose. */
  authRules: unknown;
  /** `apps.custom_domain` — ASCII hostname the owner bound, or null. */
  customDomain: string | null;
  /** `apps.custom_domain_verified_at` — null means stored but NOT served. */
  customDomainVerifiedAt: string | null;
  /**
   * The app takes visitor actions at `/__teamclu/action` (see
   * `apps-action-gateway.ts`). Set by `withActionLogin`, not read off the row.
   */
  actionLogin?: boolean;
}

/**
 * Who the gateway decided is making this request.
 *
 * Passed to {@link proxyToApp} rather than assembled there: the proxy has no
 * business knowing how a visitor was authenticated, and the gate has no
 * business writing headers.
 */
export type ProxyIdentity = {
  userId: string;
  email: string;
  orgId: string | null;
};

export type LookupVanityApp = (host: string) => Promise<VanityApp | null>;

/**
 * Of the apps sharing a slug (one per team at most), the one whose id starts
 * with the prefix from the hostname.
 *
 * Two hits means two teams whose slugs AND id prefixes collide — serving either
 * would be a coin flip between different teams' apps, so serve neither.
 */
export function selectByIdPrefix(rows: VanityApp[], idPrefix: string): VanityApp | null {
  const hits = rows.filter((r) => typeof r.id === "string" && r.id.startsWith(idPrefix));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Reads via PostgREST with the service-role key, which is how every other
 * tokenless path here reads the database.
 *
 * Code hosts read both storage representations in one query, gated on active
 * mode. Two rows can collide during migration, so ambiguous results fail closed.
 *
 * Legacy hosts filter on slug and match the id prefix in memory rather than asking
 * PostgREST for `id like '…%'`: `id` is a uuid column, and Postgres has no
 * `uuid ~~ text` operator — that filter fails as a query error, not as an empty
 * result. At most one row per team shares a slug, so the list is tiny.
 */
const LOOKUP_COLUMNS =
  "id, slug, app_code, function_naming_mode, uses_app_code_domain, fc_endpoint, fc_function_name, fc_status, infra_profile, org_id, auth_mode, auth_audience, auth_scope, auth_rules, custom_domain, custom_domain_verified_at";

function mapVanityRow(r: any, binding: EntryBinding): VanityApp {
  return {
    ...binding,
    id: r.id,
    slug: r.slug,
    appCode: r.app_code ?? null,
    functionNamingMode: readFunctionNamingMode(r.function_naming_mode),
    usesAppCodeDomain: r.uses_app_code_domain,
    fcEndpoint: r.fc_endpoint ?? null,
    ...(r.fc_function_name ? { fcFunctionName: r.fc_function_name } : {}),
    fcStatus: r.fc_status ?? null,
    infraProfile: r.infra_profile ?? null,
    orgId: r.org_id ?? null,
    authMode: r.auth_mode ?? null,
    authAudience: r.auth_audience ?? null,
    authScope: r.auth_scope ?? null,
    authRules: r.auth_rules ?? null,
    customDomain: r.custom_domain ?? null,
    customDomainVerifiedAt: r.custom_domain_verified_at ?? null,
  };
}

export function makeSupabaseVanityLookup(getClient: () => any, env = process.env): LookupVanityApp {
  return async (host: string) => {
    const name = host.split(":")[0].trim().toLowerCase();
    const parsed = parseAppPublicHost(host, env);
    const db = getClient();
    const serve = async (row: any, requestedId?: string) => {
      const resolved = await servingEntry(db, row, requestedId);
      if (!resolved) return null;
      const app = mapVanityRow(resolved.row, resolved.binding);
      if (app.sessionVersion !== undefined && !appOrigins(app, env).some(url => new URL(url).hostname === name)) return null;
      return app;
    };
    const read = async (filter: (q: any) => any) => {
      const { data, error } = await readEntryRows(db, LOOKUP_COLUMNS, filter);
      if (error) throw new Error(`${parsed ? "vanity app" : "custom domain"} lookup failed: ${error.message}`);
      return data ?? [];
    };
    if (parsed?.environmentCode) {
      const { data, error } = await db.from("app_environments").select("id, app_id")
        .eq("code", parsed.environmentCode).maybeSingle();
      if (error) throw new Error("environment host lookup failed");
      if (!data) return null;
      const rows = await read(q => q.eq("id", data.app_id).limit(2));
      if (rows.length !== 1) return null;
      const app = await serve(rows[0], data.id);
      return app?.functionNamingMode === "environment_code" && app.id === data.app_id && app.environmentId === data.id && app.environmentCode === parsed.environmentCode ? app : null;
    }
    if (parsed?.appCode) {
      const rows = await read(q => q.in("app_code", appCodeStorageCandidates(parsed.appCode))
        .eq("uses_app_code_domain", true).limit(2));
      return rows.length === 1 && rows[0].function_naming_mode !== "environment_code" ? serve(rows[0]) : null;
    }
    if (parsed) {
      let rows = await read(q => q.eq("slug", parsed.slug).limit(50));
      // If the slug page may be truncated, narrow by a typed UUID range, never LIKE.
      if (rows.length >= 50) {
        rows = await read(q => q.eq("slug", parsed.slug)
          .gte("id", parsed.idPrefix + "-0000-0000-0000-000000000000")
          .lte("id", parsed.idPrefix + "-ffff-ffff-ffff-ffffffffffff").limit(2));
      }
      const hits = rows.filter((r: any) => r.id.startsWith(parsed.idPrefix));
      return hits.length === 1 && hits[0].function_naming_mode !== "environment_code" ? serve(hits[0]) : null;
    }
    const rows = await read(q => q.eq("custom_domain", name).not("custom_domain_verified_at", "is", null).limit(2));
    return rows.length === 1 ? serve(rows[0]) : null;
  };
}

// Remember only misses. Positive rows include live policy and DB closures.
//
// The cache exists because custom domains removed the cheap way to say "this
// is not an app host". Vanity names could be rejected by parsing alone, but an
// arbitrary domain can only be ruled out by asking the database — which would
// otherwise put one query in front of EVERY Cloud API request, since those
// arrive on a hostname that parses as nothing.
//
// Misses are the common case (the API's own hostname). The
// TTL is short because a newly verified domain must start working promptly;
// `invalidateVanityHost` makes that immediate on the instance that verified it,
// and the TTL covers the others on a multi-instance deployment.
const MISS_TTL_MS = 10_000;
const CACHE_MAX = 2_000;
const hostCache = new Map<string, number>();

const cacheKey = (host: string) => host.split(":")[0].trim().toLowerCase();

/** Drop a hostname's cached answer after its binding changed. */
export function invalidateVanityHost(host: string | null | undefined): void {
  if (host) hostCache.delete(cacheKey(host));
}

/** Drop every hostname an app answers on. Never throws: callers run it after a write already landed. */
export function invalidateAppHosts(
  app: { id: string; slug: string | null | undefined; appCode?: string | null; usesAppCodeDomain?: boolean; customDomain?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): void {
  // Invalidate both aliases even before opt-in, including a cached code-host miss.
  for (const code of [null, app.appCode]) {
    const origin = appPublicUrl(app.slug, app.id, env, code);
    if (origin) invalidateVanityHost(origin.slice("https://".length));
  }
  invalidateVanityHost(app.customDomain);
}

/** Test seam — the cache is process-local and would leak between tests. */
export function __resetVanityCache(): void {
  hostCache.clear();
}

/**
 * The lookup, with the client built per call rather than at wiring time so a
 * deployment that never serves a vanity host never constructs one.
 */
export function makeVanityLookup(deps: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getServiceRoleClient: () => any;
}): LookupVanityApp {
  const lookup = makeSupabaseVanityLookup(deps.getServiceRoleClient);
  return async (host: string) => {
    const key = cacheKey(host);
    if (!key) return null;
    // Creation can commit on a different worker. Never cache an e- host miss.
    if (parseAppPublicHost(key)?.environmentCode) return lookup(host);
    const now = Date.now();
    if ((hostCache.get(key) ?? 0) > now) return null;
    // Positive answers contain authorization and lifecycle state. Never serve
    // a cached live row after another worker starts an uninstall.

    const app = await lookup(host);
    if (app) {
      hostCache.delete(key);
      return app;
    }
    if (hostCache.size >= CACHE_MAX) {
      for (const [k, expires] of hostCache) if (expires <= now) hostCache.delete(k);
      if (hostCache.size >= CACHE_MAX) hostCache.clear();
    }
    hostCache.set(key, now + MISS_TTL_MS);
    return null;
  };
}

/** A successful endpoint remains servable while a replacement builds or fails. */
export function isServable(app: VanityApp | null): app is VanityApp & { fcEndpoint: string } {
  return !!app && !!app.fcEndpoint && ["live", "awaiting_build", "building", "deploying", "deploy_error"].includes(app.fcStatus ?? "");
}

// Hop-by-hop headers are connection-scoped: forwarding them corrupts the next
// hop's framing (RFC 9110 §7.6.1). `host` is dropped separately because fetch
// derives it from the upstream URL — and FC routes on it, so passing the
// client's Host through would reach the wrong function or none at all.
const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

function strip(headers: Headers): Headers {
  const out = new Headers(headers);
  for (const h of HOP_BY_HOP) out.delete(h);
  return out;
}

/** The host of a URL-shaped header value, or undefined when it is not one. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    // `Origin: null` (a sandboxed iframe's opaque origin) lands here, as does
    // any malformed Referer. Neither identifies a site, so neither can be
    // called same-origin.
    return undefined;
  }
}

/**
 * Answer the `Sec-Fetch-Site` question the browser declined to answer.
 *
 * A framework guards its server functions by asking whether the request came
 * from its own pages. `Sec-Fetch-Site` is the header that says so directly, and
 * every other answer is a guess built from names: the guard falls back to
 * comparing `Origin` against the origin it derives from its own `request.url` —
 * which is the UPSTREAM FC hostname, because FC routes on Host and `fetch`
 * cannot override it, so the vanity name the browser used never reaches the app.
 * Every same-origin request from the app's own pages then looks foreign.
 *
 * That is not hypothetical: TanStack Start answers a bare `403 Forbidden`, and
 * the first app deployed on a vanity host had every one of its server functions
 * refused. Browsers attach `Sec-` metadata only to trustworthy origins and apps
 * are served over plain HTTP today, so the header that would have settled it is
 * absent exactly where it is needed.
 *
 * This proxy is the one hop that knows both names, so it fills the header in.
 * Comparing hosts and not full origins is deliberate: whether the client spoke
 * HTTP or HTTPS is not knowable here once TLS terminates upstream, and the
 * scheme is not what the question is about.
 *
 * `Origin` and `Referer` are passed through untouched — an app's own logs should
 * keep showing the hostname its visitor actually typed.
 *
 * Only filled in when ABSENT. Over HTTPS the browser sends its own value, which
 * also distinguishes `same-site` from `cross-site` as this cannot. Forging it is
 * not a way in: `Sec-`-prefixed names are forbidden header names, so page script
 * cannot set one, and a client speaking HTTP directly is not what a CSRF check
 * defends against — it can already send whatever it likes.
 */
function fillFetchMetadata(headers: Headers, incoming: URL): void {
  if (headers.has("sec-fetch-site")) return;
  // Origin first: a same-origin GET carries only a Referer, and a POST carries
  // both. Either one names the page the request came from.
  const initiator = headers.get("origin") ?? headers.get("referer");
  if (!initiator) return;
  const host = hostOf(initiator);
  if (host === undefined) return;
  headers.set("sec-fetch-site", host === incoming.host ? "same-origin" : "cross-site");
}

/**
 * Function Compute stamps a bare `Content-Disposition: attachment` on every
 * response served through its default `*.fcapp.run` hostname, so that nobody
 * uses that hostname as a website: the browser downloads the page instead of
 * rendering it. It arrives on the upstream response, not from the app — this
 * was verified against the trigger URL directly, which carries it too.
 *
 * We are serving the app on its own hostname through our own proxy, so the
 * measure no longer applies and passing it through would make every deployed
 * page a download prompt.
 *
 * Only the BARE value is dropped. An app's own download (`attachment;
 * filename="report.csv"`) carries parameters, is deliberate, and is left alone.
 */
function stripForcedDownload(headers: Headers): Headers {
  if (headers.get("content-disposition")?.trim().toLowerCase() === "attachment") {
    headers.delete("content-disposition");
  }
  return headers;
}

/**
 * Marks a browser as having been sent to HTTPS already, so a wrong guess costs
 * one redirect instead of an endless loop. Deliberately short-lived and not
 * `Secure`: it has to be readable on the HTTP request that follows.
 */
const REDIRECT_ONCE_COOKIE = "_tc_https";

/** Sec-Fetch metadata, which browsers send to trustworthy origins only. */
function hasFetchMetadata(headers: Headers): boolean {
  for (const name of headers.keys()) {
    if (name.startsWith("sec-fetch-")) return true;
  }
  return false;
}

/**
 * Send a plain-HTTP page load to the HTTPS address of the same app, or null to
 * serve the request as it came.
 *
 * Apps were reachable over HTTP alone until their domain got a certificate, so
 * every link handed out until then — bookmarks, QR codes, links pasted into
 * chats — is an `http://` one. This turns those into the HTTPS page, which
 * matters beyond tidiness: over HTTPS the browser sends `Sec-Fetch-Site` itself
 * and the app's own CSRF check works without anything filled in for it.
 *
 * Deciding whether the client spoke HTTPS is the hard part, because TLS
 * terminates at the FC gateway and nothing inside the container can observe it
 * directly. Rather than trusting one header, this refuses to redirect whenever
 * ANY of these says otherwise:
 *
 *   * `x-forwarded-proto: https` — the direct answer, when the gateway gives one.
 *   * any `Sec-Fetch-*` header — browsers attach these to trustworthy origins
 *     only, so their presence means the page was already loaded over HTTPS.
 *     This is what makes a loop impossible for a current browser even if the
 *     forwarded header is missing or wrong: after the redirect the request
 *     carries them, and this returns null.
 *   * the one-shot cookie — a browser too old for Sec-Fetch metadata (Safari
 *     before 16.4) would otherwise be sent round forever. It gets exactly one
 *     redirect, lands on HTTPS, and is served normally from there.
 *
 * Only document navigations are touched. A server function POST or an API call
 * is left alone: redirecting those would change a request the app is in the
 * middle of, and they work over either scheme anyway.
 *
 * 302, not 301: a permanent redirect is cached by the browser and would be
 * painful to walk back if a deployment ever serves apps over HTTP on purpose.
 */
export function httpsRedirect(request: Request, host: string): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const headers = request.headers;
  if (headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https") return null;
  if (hasFetchMetadata(headers)) return null;
  if (headers.get("cookie")?.includes(`${REDIRECT_ONCE_COOKIE}=`)) return null;

  // A page load, not a fetch for data: `Accept` is the only thing that
  // separates them once the Sec-Fetch headers are gone.
  if (!headers.get("accept")?.includes("text/html")) return null;

  const incoming = new URL(request.url);
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://${host}${incoming.pathname}${incoming.search}`,
      "set-cookie": `${REDIRECT_ONCE_COOKIE}=1; Path=/; Max-Age=60; SameSite=Lax`,
      // The address depends on request headers, so a shared cache must not
      // hand this redirect to the next visitor.
      "cache-control": "no-store",
    },
  });
}

const internalHeaders = ["x-mse-consumer", "x-teamclu-origin-token", "x-teamclu-readiness-nonce", "x-teamclu-caller-app"];

function isInternalPath(path: string, remainingDecodes = 3): boolean {
  try {
    // Routers may drop matrix parameters before decoding a separator inside
    // the value. Check that interpretation at each bounded decoding layer.
    if (/;|%3b/i.test(path)) {
      const stripped = path.replace(/(?:;|%3b)[^/]*/gi, "");
      if (isInternalPath(stripped, remainingDecodes)) return true;
      // Other routers recognize backslashes as separators before stripping.
      if (path.includes("\\") && isInternalPath(path.replace(/\\/g, "/"), remainingDecodes)) return true;
    }
    if (/%[0-9a-f]{2}/i.test(path)) {
      return remainingDecodes === 0 || isInternalPath(decodeURIComponent(path), remainingDecodes - 1);
    }
    const normalized = path.replace(/[\\/]+/g, "/");
    const canonical = new URL("https://internal.invalid" + normalized);
    return /^\/internal\/api\/v1(?:\/|$)/i.test(canonical.pathname);
  } catch { return true; }
}

async function internalNamespaceReserved(appId: string) {
  const { makeKongControllerRpc } = await import("./supabase-repo/app-api-kong-controller.js");
  const result = await makeKongControllerRpc()("app_api_internal_namespace_reserved", {p_app_id:appId});
  if (typeof result !== "boolean") throw Error("Internal scope unavailable");
  return result;
}

/**
 * Proxy one request to the app's FC trigger, streaming both ways.
 *
 * Response headers pass through untouched apart from hop-by-hop ones: the app
 * owns its own content-type, caching and CORS, and second-guessing them here
 * is how a proxy starts breaking the very apps it serves.
 */
export async function proxyToApp(
  request: Request,
  endpoint: string,
  fetchImpl: typeof fetch = fetch,
  identity: ProxyIdentity | null = null,
  origin?: { target: OriginTarget; config: OriginAuthConfig; verifiedPrivateRegion?: string },
  appId = origin?.target.appId,
  reserved = internalNamespaceReserved,
): Promise<Response> {
  let protectedOrigin = false;
  let upstream: URL;
  try {
    if (origin?.verifiedPrivateRegion) {
      if (!privateFcTriggerUrl(endpoint, origin.verifiedPrivateRegion)) throw new Error("Invalid native FC endpoint");
      protectedOrigin = true;
    } else if (origin) {
      protectedOrigin = classifyOriginEndpoint(endpoint, origin.target, origin.config.routeDomain) === "protected";
    }
    upstream = new URL(endpoint);
  } catch {
    return new Response("app origin is unavailable", { status: 503 });
  }
  const incoming = new URL(request.url);
  // Check only reserved paths or headers. Retain the boundary across mode
  // changes, including suspended providers and fallback to static inventory.
  const internalPath = isInternalPath(incoming.pathname);
  let registryApp = false;
  if (appId && (internalPath || internalHeaders.some(name => request.headers.has(name)))) {
    try { registryApp = await reserved(appId); }
    catch { return new Response(null, {status:503}); }
    if (registryApp && internalPath) return new Response(null, {status:404});
  }
  upstream.pathname = incoming.pathname;
  upstream.search = incoming.search;

  const headers = strip(request.headers);
  headers.delete("host");
  headers.delete(CRON_ENTRY_HEADER);
  if (registryApp) for (const name of internalHeaders) headers.delete(name);
  headers.delete("x-teamclu-origin-authorization");
  // Reserve this for FC's fixed signed-version mapping, including legacy apps.
  headers.delete(ORIGIN_VERSION_HEADER);
  // Drop any client-supplied identity BEFORE writing our own, and drop it
  // unconditionally — including on apps with no login wall, where `identity`
  // is null and nothing is written back. Skipping the delete in that branch
  // would let anyone hand an app a forged X-Teamclu-User-Id simply by setting
  // the header themselves.
  // The host cookie belongs to the gateway. Forward only application cookies.
  const cookies = headers.get("cookie");
  if (cookies) {
    const forwarded = cookies.split(";").filter(c => c.split("=")[0].trim() !== APP_COOKIE).join(";").trim();
    if (forwarded) headers.set("cookie", forwarded);
    else headers.delete("cookie");
  }
  headers.delete("x-teamclu-app-environment-id");
  headers.delete("x-teamclu-environment-id");
  headers.delete("x-teamclu-app-id");
  headers.delete("x-teamclu-user-id");
  headers.delete("x-teamclu-user-email");
  headers.delete("x-teamclu-org-id");
  // Gitea's reverse-proxy identity headers. An app endpoint is a stored URL its
  // creator can change; if it ever pointed at a Gitea, these would name the
  // Gitea user. FC is not on Gitea's network, but the proxy never forwards
  // them anyway.
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith("x-webauth-")) headers.delete(name);
  }
  if (identity) {
    headers.set("x-teamclu-user-id", identity.userId);
    if (identity.email && !isWecomPlaceholderEmail(identity.email)) headers.set("x-teamclu-user-email", identity.email);
    if (identity.orgId) headers.set("x-teamclu-org-id", identity.orgId);
  }
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));
  fillFetchMetadata(headers, incoming);

  if (protectedOrigin) {
    try {
      const token = await signOriginToken(origin!.config, origin!.target, upstream.hostname);
      headers.set("x-teamclu-origin-authorization", `Bearer ${token}`);
    } catch {
      return new Response("app origin is unavailable", { status: 503 });
    }
  }

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let res: Response;
  try {
    res = await fetchImpl(upstream, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      // Node's fetch refuses a streamed body without it, and buffering instead
      // would hold whole uploads in the API's memory.
      ...(hasBody ? { duplex: "half" } : {}),
      // A 302 belongs to the app; following it here would silently rewrite the
      // app's own navigation into a response from a different URL.
      redirect: "manual",
    } as RequestInit);
  } catch (error) {
    // A transport error can include outbound headers; do not expose or log a JWT.
    if (protectedOrigin) return new Response("app origin is unavailable", { status: 502 });
    throw error;
  }

  const responseHeaders = stripForcedDownload(strip(res.headers));
  responseHeaders.delete("x-teamclu-origin-authorization");
  responseHeaders.delete(ORIGIN_VERSION_HEADER);
  return new Response(res.body, { status: res.status, headers: responseHeaders });
}

/** Called on a fresh serving snapshot, never an HTTP request or cached host. */
export function fcGatewayPolicy(app: Pick<VanityApp, "id" | "slug" | "orgId" | "environmentId" | "initialEnvironmentId" |
  "appCode" | "environmentCode" | "functionNamingMode" | "usesAppCodeDomain" | "authMode" | "authAudience" |
  "authScope" | "authRules" | "customDomain" | "customDomainVerifiedAt">, env = process.env) {
  const login = app.authMode;
  const hosts = appOrigins(app, env).sort();
  if (!app.id || !app.environmentId || !hosts.length || (login !== "platform" && login !== "none") ||
      (login === "platform" && (!app.orgId || !["all", "paths"].includes(app.authScope) ||
        !["any", "org"].includes(app.authAudience) || !Array.isArray(app.authRules) ||
        resolvePathPolicy("/", app.authScope, app.authRules).unreadable))) throw Error("fc_gateway_unverified");
  const routingDigest = createHash("sha256").update(JSON.stringify([
    app.id, app.environmentId, app.orgId, hosts, login, app.authScope, app.authAudience, app.authRules,
  ])).digest("hex");
  return { login, routingDigest } as const;
}
