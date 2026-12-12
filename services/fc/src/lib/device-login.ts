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

export function deviceLoginQr(code: string): string {
  return `${DEVICE_LOGIN_QR_PREFIX}${code}`;
}

/** A secret this module minted: 43 base64url characters. */
export function isDeviceLoginSecret(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}
