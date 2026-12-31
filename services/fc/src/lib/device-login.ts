// Device login (#2322): a signed-in desktop shows a QR code, a phone scans it,
// the desktop confirms, and the phone gets a session for the same account.
// The state machine lives in amux.device_login_* (migration
// 20261212090000_device_login.sql); this module holds the secrets' shape.
//
// Two secrets, both 32 random bytes in base64url, stored only as SHA-256 hex:
//   code        — in the QR code; claims the login once.
//   claimToken  — handed to the phone that claimed it; redeems the session.
import { createHash, randomBytes } from "node:crypto";

export const DEVICE_LOGIN_QR_PREFIX = "teamclu://device-login?code=";

export function newDeviceLoginSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Canonical http(s) Cloud API base URL for device-login links, or null when
 * `raw` is absent or invalid. Strips query, fragment, and trailing slashes;
 * rejects non-http(s) schemes and embedded credentials.
 */
export function normalizeDeviceLoginServer(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  parsed.search = "";
  parsed.hash = "";
  let path = parsed.pathname;
  while (path.endsWith("/") && path.length > 1) {
    path = path.slice(0, -1);
  }
  parsed.pathname = path === "/" ? "" : path;
  return parsed.toString().replace(/\/$/, "") || null;
}

/**
 * Custom-scheme deep link that hands the code (and server, when known) to an
 * installed mobile app.
 */
export function deviceLoginAppUrl(code: string, server?: string | null): string {
  const normalizedServer = normalizeDeviceLoginServer(server);
  if (normalizedServer) {
    return `${DEVICE_LOGIN_QR_PREFIX}${code}&server=${encodeURIComponent(normalizedServer)}`;
  }
  return `${DEVICE_LOGIN_QR_PREFIX}${code}`;
}

/**
 * The QR payload. With the API's public origin it is a web URL, so a scanner
 * other than the mobile app (WeChat, the system camera) lands on the page in
 * lib/device-login-page.ts instead of showing a bare string; the apps read
 * the `code` and `server` parameters from either form. Without an origin, the
 * app scheme.
 */
export function deviceLoginQr(code: string, origin?: string | null): string {
  const normalizedOrigin = normalizeDeviceLoginServer(origin);
  if (normalizedOrigin) {
    return `${normalizedOrigin}/device-login?code=${code}&server=${encodeURIComponent(normalizedOrigin)}`;
  }
  return `${DEVICE_LOGIN_QR_PREFIX}${code}`;
}

/** A secret this module minted: 43 base64url characters. */
export function isDeviceLoginSecret(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}
