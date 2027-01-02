/**
 * Skill approvals — what a connection and a signed request may look like.
 *
 * Design: docs/specs/2026-12-31-approval-token-connections.md
 */

import { ApiError } from "../http-utils.js";

export const CALL_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type CallMethod = (typeof CALL_METHODS)[number];

/**
 * `path` keeps its query string: this is exactly what gets sent. `bodyText` is
 * the body as the exact text that was hashed and will be sent again, so both
 * sides arrive at the same digest.
 */
export type ApiCall = { method: CallMethod; path: string; bodyText: string };
/** What a token's `requester` and `approver` hold. */
export const IDENTITY_MODES = ["email", "user_id"] as const;
export type IdentityMode = (typeof IDENTITY_MODES)[number];
/** A row without a mode predates the choice, when every token named an email. */
export const identityModeOf = (row: { identity_mode?: string | null }): IdentityMode =>
  row.identity_mode === "user_id" ? "user_id" : "email";

export type ConnectionWrite = {
  name: string; baseUrl: string; status: "active" | "inactive";
  /** Absent: `email` for a new connection, unchanged for an existing one. */
  identityMode?: IdentityMode;
};

const PATH_RE = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,=:@/]|%[0-9A-Fa-f]{2})*$/;
const QUERY_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?[\]]|%[0-9A-Fa-f]{2})*$/;
const OVERRIDE_KEYS = new Set(["_method", "x-http-method-override"]);

function bad(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max) {
    bad(`${field} must be 1-${max} characters`);
  }
  return v.trim();
}

function readStatus(v: unknown): "active" | "inactive" {
  if (v === undefined) return "active";
  if (v === "active" || v === "inactive") return v;
  bad("status must be active or inactive");
}

function readIdentityMode(v: unknown): IdentityMode {
  if ((IDENTITY_MODES as readonly unknown[]).includes(v)) return v as IdentityMode;
  bad(`identityMode must be one of ${IDENTITY_MODES.join(", ")}`);
}

function readBaseUrl(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    bad("baseUrl must be an https URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    bad("baseUrl must be an https URL without credentials, query or fragment");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * A connection holds no credential and the cloud never calls it. A body from a
 * client that still offers that is refused, so nobody thinks it was stored.
 */
export function readConnectionWrite(raw: unknown): ConnectionWrite {
  if (!isObject(raw)) bad("body must be an object");
  if (raw.mode !== undefined && raw.mode !== null && raw.mode !== "token") {
    bad("the cloud no longer sends requests for a connection; the business system decides each request");
  }
  if (raw.secret !== undefined) bad("a connection stores no secret");
  if (raw.directCalls === true) bad("a connection has no direct calls; the business system decides each request");
  return {
    name: text(raw.name, "name", 80), baseUrl: readBaseUrl(raw.baseUrl), status: readStatus(raw.status),
    ...(raw.identityMode === undefined ? {} : { identityMode: readIdentityMode(raw.identityMode) }),
  };
}

function checkPathSegments(path: string) {
  const raw = path.split("/").slice(1);
  if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
  for (const part of raw) {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return bad("path has an invalid escape");
    }
    if (!seg || seg === "." || seg === "..") bad("path must not contain empty or dot segments");
    // eslint-disable-next-line no-control-regex
    if (/[/\\;%\u0000-\u001f\u007f]/.test(seg)) bad("path must not contain encoded separators");
  }
}

/**
 * The method and path a token is signed for. Anything that could make the
 * signed request reach another endpoint is refused.
 */
export function readCallTarget(raw: { method?: unknown; path?: unknown }): { method: CallMethod; path: string } {
  const method = typeof raw.method === "string" ? raw.method.toUpperCase() : "";
  if (!(CALL_METHODS as readonly string[]).includes(method)) bad("method must be POST, PUT, PATCH or DELETE");
  if (typeof raw.path !== "string" || raw.path.length > 2000) bad("path must be a string of at most 2000 characters");
  const cut = raw.path.indexOf("?");
  const path = cut < 0 ? raw.path : raw.path.slice(0, cut);
  const query = cut < 0 ? "" : raw.path.slice(cut + 1);
  if (!PATH_RE.test(path) || !QUERY_RE.test(query)) {
    bad("path must start with / and be URL-encoded, without a host or fragment");
  }
  checkPathSegments(path);
  for (const key of new URLSearchParams(query).keys()) {
    if (OVERRIDE_KEYS.has(key.toLowerCase())) bad(`query must not contain ${key}`);
  }
  return { method: method as CallMethod, path: raw.path };
}
