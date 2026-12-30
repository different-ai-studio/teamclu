import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Short-lived viewer-scoped embed token for the right-hand single-instance
 * App Side Panel (#2816).
 *
 * Why this exists: App Auth session cookies use `SameSite=Lax`
 * (`apps-auth-session.ts`), which cross-site embedded views in Tauri/browsers
 * do not transmit. Sending `X-TeamClu-Embed-Token` (or redeeming it on first
 * entry) authenticates the *viewer* (never the message sender) cleanly without
 * relaxing SameSite on browser cookies.
 */
export const APP_EMBED_TOKEN_HEADER = "x-teamclu-embed-token";
export const APP_EMBED_TOKEN_TTL_SECONDS = 300;

export interface AppEmbedTokenClaims {
  sub: string;
  email: string;
  orgId: string;
  appId: string;
  viewId: string;
  pathPrefix: string;
  roles: string[];
  iat: number;
  exp: number;
}

function signingSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret =
    env.APP_EMBED_TOKEN_SECRET?.trim() ||
    env.APPS_AUTH_SESSION_SECRET?.trim() ||
    env.APP_SESSION_SECRET?.trim() ||
    env.APP_SECRETS_ENCRYPTION_KEY?.trim() ||
    env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  if (!secret) {
    throw new Error("APP_EMBED_TOKEN_SECRET or APP_SESSION_SECRET is required");
  }
  return secret;
}

function b64urlEncode(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlDecode(str: string): Buffer {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  return Buffer.from(norm + pad, "base64");
}

function sign(payloadB64: string, secret: string): string {
  return b64urlEncode(createHmac("sha256", secret).update(`tc-embed-v1:${payloadB64}`).digest());
}

export function mintAppEmbedToken(
  input: Omit<AppEmbedTokenClaims, "iat" | "exp">,
  opts?: { ttlSeconds?: number; nowMs?: number; env?: NodeJS.ProcessEnv },
): { token: string; expiresAt: string; claims: AppEmbedTokenClaims } {
  const nowSec = Math.floor((opts?.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(30, Math.min(900, opts?.ttlSeconds ?? APP_EMBED_TOKEN_TTL_SECONDS));
  const claims: AppEmbedTokenClaims = {
    ...input,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const payloadB64 = b64urlEncode(JSON.stringify(claims));
  const sig = sign(payloadB64, signingSecret(opts?.env));
  return {
    token: `tce1.${payloadB64}.${sig}`,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    claims,
  };
}

export function verifyAppEmbedToken(
  token: string,
  expected: { appId: string; orgId?: string | null; path?: string },
  opts?: { nowMs?: number; env?: NodeJS.ProcessEnv },
): AppEmbedTokenClaims | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "tce1") return null;
  const [, payloadB64, sig] = parts;

  let secret: string;
  try {
    secret = signingSecret(opts?.env);
  } catch {
    return null;
  }

  const expectedSig = sign(payloadB64, secret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let claims: AppEmbedTokenClaims;
  try {
    claims = JSON.parse(b64urlDecode(payloadB64).toString("utf8")) as AppEmbedTokenClaims;
  } catch {
    return null;
  }

  const nowSec = Math.floor((opts?.nowMs ?? Date.now()) / 1000);
  if (!claims || typeof claims.sub !== "string" || !claims.sub) return null;
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) return null;
  if (claims.appId !== expected.appId) return null;
  if (expected.orgId && claims.orgId !== expected.orgId) return null;
  if (expected.path && claims.pathPrefix && !expected.path.startsWith(claims.pathPrefix)) {
    return null;
  }
  return claims;
}
