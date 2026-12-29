import { acceptLegacySession, type EntryBinding } from "./app-environments/entry.js";
import { createHash, hkdfSync, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { ApiError } from "./http-utils.js";

/**
 * Session primitives for the deployed-apps login wall
 * (`docs/specs/2026-09-08-apps-login-and-custom-domain-design.md` §4.5-§4.6).
 *
 * Five ticket kinds, one signing key, told apart by JWT `aud`:
 *
 *   * **SSO session** — lives on the central login domain. Holding one is what
 *     lets a visitor walk into a second app without seeing the login page.
 *   * **App session** — lives on one app's own hostname. Carries `aid`.
 *   * **Auth code** — the one-shot bearer that moves a login from the central
 *     domain to an app's hostname, because a cookie on `login.<domain>` cannot
 *     be read by `app.example.com`.
 *   * **Login state** — a short-lived HttpOnly cookie that binds a browser
 *     OAuth callback to its PKCE verifier and app return address.
 *   * **WeCom nonce** — pins an app login handoff to the initiating browser,
 *     environment and session version.
 *
 * The audience separation is load-bearing, not decoration: without it an SSO
 * cookie lifted from the central domain would verify as an app session, and the
 * `aid` check below would have nothing to fail on (an SSO ticket has no `aid`).
 *
 * These are JWTs rather than a hand-rolled `payload.hmac` for the same reason
 * `agent-management-grant.ts` is: `jose` is already a dependency and already
 * does constant-time comparison and `exp` enforcement. Rolling our own buys
 * nothing and is the kind of code that is wrong in ways tests do not catch.
 */

const ISSUER = "teamclu-fc";

const AUD_CRON = "teamclu-apps-cron-entry";
const AUD_SSO = "teamclu-apps-sso";
const AUD_APP = "teamclu-apps-session";
const AUD_CODE = "teamclu-apps-code";
const AUD_WECOM_NONCE = "teamclu-apps-wecom-nonce";
const AUD_LOGIN_STATE = "teamclu-apps-login-state";

/** A visitor stays signed in to the platform for a month. */
export const SSO_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Per-app sessions are shorter; the SSO cookie silently renews them. */
export const APP_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Long enough for two redirects, short enough that a leaked URL is worthless. */
export const CODE_TTL_SECONDS = 60;
/** How long a spent code id is remembered. Must exceed CODE_TTL_SECONDS. */
export const SPENT_CODE_TTL_MS = 120_000;
/** Under this much life left, `shouldRenew` asks for a fresh app cookie. */
export const APP_RENEW_WINDOW_SECONDS = 24 * 60 * 60;

export const SSO_COOKIE = "__teamclu_sso";
export const APP_COOKIE = "__teamclu_app_session";
/** Short-lived state for browser OAuth callbacks on the login host. */
export const LOGIN_STATE_COOKIE = "__teamclu_login_state";
export const LOGIN_STATE_TTL_SECONDS = 10 * 60;

/**
 * Paths the app-domain gateway owns and never forwards to the app itself.
 *
 * They live here, next to the tickets, because BOTH sides need the exact same
 * strings: the central login service builds redirect URLs out of them, and the
 * gateway matches incoming requests against them. A copy on each side is a
 * silent 404 waiting for one of the two to be edited.
 *
 * The `__` prefix is what keeps them out of the way of a user's own routes.
 */
export const APP_AUTH_CALLBACK_PATH = "/__teamclu/auth/callback";
export const APP_AUTH_LOGOUT_PATH = "/__teamclu/auth/logout";

export type WecomSessionScope = { orgId: string; tenantId: string; linkedAt?: string };
export type SsoSessionClaims = { sub: string; email: string; wecom?: WecomSessionScope };
type TicketScope = Pick<EntryBinding, "environmentId" | "sessionVersion">;

export function ticketScope(entry: TicketScope): TicketScope {
  return entry.environmentId ? {environmentId: entry.environmentId, sessionVersion: entry.sessionVersion ?? "0"} : {};
}

export function matchesEntry(ticket: TicketScope & {aid?: unknown; appId?: string}, entry?: EntryBinding) {
  if (ticket.environmentId !== undefined || ticket.sessionVersion !== undefined) {
    return !!ticket.environmentId && ticket.environmentId === entry?.environmentId &&
      ticket.sessionVersion === (entry?.sessionVersion ?? "0");
  }
  if (!entry?.environmentId && !entry?.initialEnvironmentId) return true;
  return (entry.sessionVersion ?? "0") === "0" &&
    acceptLegacySession(ticket.appId ?? str(ticket.aid), entry.environmentId ?? "", entry.initialEnvironmentId ?? "");
}

export type AppSessionClaims = TicketScope & {
  sessionId?: string;
  sub: string;
  email: string;
  appId: string;
  wecom?: WecomSessionScope;
  /** Epoch seconds. Exposed so the gateway can decide on sliding renewal. */
  expiresAt: number;
};
export type AuthCodeClaims = TicketScope & {
  sub: string;
  email: string;
  appId: string;
  /** Origin the code may be redeemed on, pinned when the code was minted. */
  redirect: string;
  jti: string;
  wecom?: WecomSessionScope;
};

/**
 * State kept in an HttpOnly cookie while a browser login provider is open.
 * The PKCE verifier never goes in the URL; the signed cookie is the only place
 * the callback can recover it.
 */
export type LoginStateClaims = TicketScope & {
  appId: string;
  redirect: string;
  next: string;
  provider: string;
  state: string;
  codeVerifier: string;
};

// --- signing key ------------------------------------------------------------

/**
 * Derived keys, memoised by the input secret so a changed env (tests, hot
 * reconfiguration) produces a different key rather than a stale one.
 */
const keyCache = new Map<string, Uint8Array>();

/**
 * The HMAC key for every ticket in this module.
 *
 * Explicit `APPS_AUTH_SESSION_SECRET` wins; otherwise the key is derived from
 * `SUPABASE_SERVICE_ROLE_KEY` with HKDF.
 *
 * The fallback is deliberate. `APP_SECRETS_ENCRYPTION_KEY` sat empty on the
 * live box for months and silently disabled the whole `platform` auth mode
 * without anyone noticing, so this feature must not ship a second env var that
 * turns it off by being unset. HKDF (not the raw key) is what keeps the derived
 * value from being usable as, or recoverable from, the service role key.
 */
function signingKey(): Uint8Array {
  const explicit = process.env.APPS_AUTH_SESSION_SECRET?.trim();
  if (explicit) {
    if (explicit.length < 32) {
      throw new ApiError(
        503,
        "apps_auth_unavailable",
        "APPS_AUTH_SESSION_SECRET must be at least 32 characters",
      );
    }
    return cached(`explicit:${explicit}`, () => new TextEncoder().encode(explicit));
  }

  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceRole) {
    throw new ApiError(
      503,
      "apps_auth_unavailable",
      "app login needs APPS_AUTH_SESSION_SECRET or SUPABASE_SERVICE_ROLE_KEY",
    );
  }
  return cached(`derived:${serviceRole}`, () => {
    const bits = hkdfSync("sha256", serviceRole, "teamclu-apps-auth", "teamclu-apps-auth-v1", 32);
    return new Uint8Array(bits);
  });
}

function cached(key: string, make: () => Uint8Array): Uint8Array {
  const hit = keyCache.get(key);
  if (hit) return hit;
  const made = make();
  keyCache.set(key, made);
  return made;
}

// --- minting ----------------------------------------------------------------

async function mint(
  audience: string,
  payload: Record<string, unknown>,
  ttlSeconds: number,
): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttlSeconds;
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(signingKey());
  return { token, expiresAt: exp };
}

// A dispatch ticket cannot establish a user session. The gateway still
// has to atomically consume the platform claim against the live deployment.
export function mintCronTicket(claimId: string, appId: string, environmentId: string, digest: string) {
  return mint(AUD_CRON, { jti: claimId, aid: appId, environmentId, digest }, 30);
}

export async function verifyCronTicket(token: string, appId: string, environmentId: string) {
  const p = await verify(token, AUD_CRON);
  if (!p || p.aid !== appId || p.environmentId !== environmentId ||
      typeof p.jti !== "string" || typeof p.digest !== "string") return null;
  return { claimId: p.jti, digest: p.digest };
}

export function mintSsoSession(
  claims: SsoSessionClaims,
  ttlSeconds = SSO_TTL_SECONDS,
): Promise<{ token: string; expiresAt: number }> {
  return mint(AUD_SSO, { sub: claims.sub, email: claims.email, ...(claims.wecom ? { wecom: claims.wecom } : {}) }, ttlSeconds);
}

export function mintAppSession(
  claims: Omit<AppSessionClaims, "expiresAt">,
  ttlSeconds = APP_TTL_SECONDS,
): Promise<{ token: string; expiresAt: number }> {
  return mint(AUD_APP, {
    ...ticketScope(claims),
    ...(claims.environmentId && { sid: claims.sessionId ?? randomUUID() }),
    sub: claims.sub,
    email: claims.email,
    aid: claims.appId,
    ...(claims.wecom ? { wecom: claims.wecom } : {}),
  }, ttlSeconds);
}

/**
 * `jti` is generated here rather than taken from the caller so there is exactly
 * one place that decides code identity — a caller reusing an id would make the
 * replay ledger silently useless.
 */
export function mintAuthCode(
  claims: Omit<AuthCodeClaims, "jti">,
  ttlSeconds = CODE_TTL_SECONDS,
): Promise<{ token: string; expiresAt: number }> {
  return mint(
    AUD_CODE,
    {
      sub: claims.sub,
      email: claims.email,
      ...ticketScope(claims),
      aid: claims.appId,
      redirect: claims.redirect,
      jti: randomUUID(),
      ...(claims.wecom ? { wecom: claims.wecom } : {}),
    },
    ttlSeconds,
  );
}

/** The shared WeCom flow stores the digest of this entire cookie. The
 * browser cannot substitute another scope without breaking that binding. */
export async function mintWecomNonce(app: EntryBinding & { id: string }, ttlSeconds: number) {
  const { token } = await mint(AUD_WECOM_NONCE, {
    aid: app.id, jti: randomUUID(), ...ticketScope(app),
  }, ttlSeconds);
  return token;
}

/** Call only after the handoff store has verified the browser nonce digest.
 * Pre-upgrade random nonces had no JWT separators and no environment scope. */
export async function matchesWecomNonce(nonce: string, app: EntryBinding & { id: string }) {
  if (!nonce.includes(".")) return matchesEntry({ appId: app.id }, app);
  const claims = await verify(nonce, AUD_WECOM_NONCE);
  return !!claims && claims.aid === app.id && !!str(claims.jti) && matchesEntry(claims, app);
}

export function mintLoginState(
  claims: LoginStateClaims,
  ttlSeconds = LOGIN_STATE_TTL_SECONDS,
): Promise<{ token: string; expiresAt: number }> {
  return mint(
    AUD_LOGIN_STATE,
    {
      ...ticketScope(claims),
      aid: claims.appId,
      redirect: claims.redirect,
      next: claims.next,
      provider: claims.provider,
      state: claims.state,
      code_verifier: claims.codeVerifier,
    },
    ttlSeconds,
  );
}

// --- verification -----------------------------------------------------------

/**
 * `null` means "this ticket is not valid" — an unauthenticated visitor, which
 * is an ordinary state and not an error. A missing signing key still throws:
 * that is a deployment fault, and answering "not logged in" would turn a
 * misconfigured box into an infinite redirect loop instead of a 503.
 */
async function verify(token: string, audience: string): Promise<Record<string, unknown> | null> {
  const key = signingKey();
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience,
      algorithms: ["HS256"],
    });
    return typeof payload.exp === "number" ? payload as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const isWecomPlaceholderEmail = (email: string): boolean => /@teamclu\.wecom$/i.test(email);

/** A scoped WeCom ticket can explicitly say that no email is available. */
function hasSessionEmail(payload: Record<string, unknown>, wecom?: WecomSessionScope): boolean {
  return typeof payload.email === "string" && (payload.email !== "" || !!wecom);
}

function parseWecomScope(value: unknown): WecomSessionScope | null {
  if (!value || typeof value !== "object") return null;
  const { orgId, tenantId, linkedAt } = value as Record<string, unknown>;
  if (linkedAt !== undefined && (typeof linkedAt !== "string" || !Number.isFinite(Date.parse(linkedAt)))) return null;
  return typeof orgId === "string" && orgId && typeof tenantId === "string" && tenantId
    ? { orgId, tenantId, ...(typeof linkedAt === "string" ? { linkedAt } : {}) }
    : null;
}

export type ConsumeWecomAppCode = (jti: string, expiresAt: number, scope: WecomSessionScope) => Promise<boolean>;

export async function verifySsoSession(token: string): Promise<SsoSessionClaims | null> {
  const payload = await verify(token, AUD_SSO);
  if (!payload) return null;
  const claims: SsoSessionClaims = { sub: str(payload.sub), email: str(payload.email) };
  if (payload.wecom !== undefined) {
    const scope = parseWecomScope(payload.wecom);
    if (!scope) return null;
    claims.wecom = scope;
  }
  return claims.sub && hasSessionEmail(payload, claims.wecom) ? claims : null;
}

/**
 * `expectedAppId` is required, not optional.
 *
 * Without it, a cookie minted for app A verifies fine on app B whenever the two
 * share a parent domain — which every vanity host does
 * (`*.apps.<domain>`). Making the caller pass the app it just resolved from the
 * Host means the check cannot be forgotten at a call site.
 */
export async function verifyAppSession(
  token: string,
  expectedAppId: string,
  entry?: EntryBinding,
): Promise<AppSessionClaims | null> {
  const payload = await verify(token, AUD_APP);
  if (!payload) return null;
  const claims: AppSessionClaims = {
    sub: str(payload.sub),
    email: str(payload.email),
    appId: str(payload.aid),
    expiresAt: typeof payload.exp === "number" ? payload.exp : 0,
  };
  if (!claims.sub || !claims.appId) return null;
  if (!expectedAppId || claims.appId !== expectedAppId) return null;
  if (!matchesEntry(payload, entry)) return null;
  if (entry?.environmentId) {
    claims.sessionId = str(payload.sid) || createHash("sha256").update(token).digest("hex");
    if (entry.sessionActive && !await entry.sessionActive(claims.sessionId)) return null;
    Object.assign(claims, ticketScope(entry));
  }
  if (payload.wecom !== undefined) {
    const scope = parseWecomScope(payload.wecom);
    if (!scope) return null;
    claims.wecom = scope;
  }
  return hasSessionEmail(payload, claims.wecom) ? claims : null;
}

// --- one-shot codes ---------------------------------------------------------

/** jti → epoch ms after which the entry may be forgotten. */
const spentCodes = new Map<string, number>();

function sweepSpentCodes(now = Date.now()): void {
  for (const [jti, expiresAt] of spentCodes) {
    if (expiresAt <= now) spentCodes.delete(jti);
  }
}

/**
 * Redeem a code exactly once.
 *
 * Order matters: signature, then audience, then the app and origin it was
 * pinned to, and only then is the id burned. Burning first would let anyone
 * holding a code invalidate it by redeeming it against the wrong origin —
 * turning a tampered request into a denial of service on a legitimate login.
 */
export async function consumeAuthCode(
  token: string,
  expected: EntryBinding & { appId: string; redirect: string; orgId?: string | null },
  consumeWecomCode?: ConsumeWecomAppCode,
): Promise<AuthCodeClaims | null> {
  const payload = await verify(token, AUD_CODE);
  if (!payload) return null;

  const claims: AuthCodeClaims = {
    sub: str(payload.sub),
    email: str(payload.email),
    appId: str(payload.aid),
    redirect: str(payload.redirect),
    jti: str(payload.jti),
  };
  if (!claims.sub || !claims.appId || !claims.redirect || !claims.jti) return null;
  if (claims.appId !== expected.appId) return null;
  if (!matchesEntry(payload, expected) || claims.redirect !== expected.redirect) return null;
  if (payload.wecom !== undefined) {
    const scope = parseWecomScope(payload.wecom);
    if (!scope || !hasSessionEmail(payload, scope) || scope.orgId !== expected.orgId || !consumeWecomCode ||
        typeof payload.exp !== "number" || !(await consumeWecomCode(claims.jti, payload.exp, scope))) return null;
    return { ...claims, wecom: scope };
  }

  if (!hasSessionEmail(payload)) return null;
  const now = Date.now();
  sweepSpentCodes(now);
  if (spentCodes.has(claims.jti)) return null;
  spentCodes.set(claims.jti, now + SPENT_CODE_TTL_MS);
  return claims;
}

export async function verifyLoginState(token: string): Promise<LoginStateClaims | null> {
  const payload = await verify(token, AUD_LOGIN_STATE);
  if (!payload) return null;
  const claims: LoginStateClaims = {
    ...ticketScope(payload),
    appId: str(payload.aid),
    redirect: str(payload.redirect),
    next: str(payload.next),
    provider: str(payload.provider),
    state: str(payload.state),
    codeVerifier: str(payload.code_verifier),
  };
  if (
    !claims.appId ||
    !claims.redirect ||
    !claims.next ||
    !claims.provider ||
    !claims.state ||
    !claims.codeVerifier
  ) return null;
  return claims;
}

/** Test seam — the ledger is process-local and would otherwise leak between tests. */
export function __resetSpentCodes(): void {
  spentCodes.clear();
}

// --- cookies ----------------------------------------------------------------

/**
 * One `Set-Cookie` value.
 *
 * No `Domain` attribute, on purpose: the cookie then belongs to exactly the
 * host that set it. That is what keeps one app's session off every other app
 * under `*.apps.<domain>`, and it is why a custom domain needs its own cookie
 * rather than inheriting the central one.
 *
 * `secure` is a parameter rather than a constant so a plain-http local box can
 * still log in; every real deployment terminates TLS at Caddy and passes true.
 */
export function serializeSessionCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  secure = true,
): string {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.splice(3, 0, "Secure");
  return parts.join("; ");
}

/** Expire a cookie. Same attributes as minting, or the browser keeps the old one. */
export function clearSessionCookie(name: string, secure = true): string {
  return serializeSessionCookie(name, "", 0, secure);
}

/**
 * Pull one cookie out of a `Cookie` header.
 *
 * Splits on the first `=` only: a JWT is base64url, which never contains `=`
 * except as padding, but a value that did would otherwise be silently truncated.
 */
export function readCookie(header: string | undefined | null, name: string): string | null {
  if (!header) return null;
  for (const pair of header.split(";")) {
    const trimmed = pair.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    return trimmed.slice(eq + 1);
  }
  return null;
}

/**
 * Whether an app session is close enough to expiry to be worth re-issuing on
 * this response. Sliding renewal keeps an active visitor from being bounced to
 * the login domain every seventh day.
 */
export function shouldRenew(expiresAtSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return expiresAtSeconds - nowSeconds < APP_RENEW_WINDOW_SECONDS;
}
