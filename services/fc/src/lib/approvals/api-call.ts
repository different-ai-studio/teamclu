/**
 * API rules — one write request to a business system, matched by method and path.
 *
 * Design: docs/specs/2026-12-26-approval-api-rules-design.md
 *
 * A call no rule matches is sent without approval, so anything that could make
 * one endpoint look like another (double slashes, encoded separators, method
 * overrides) is refused here instead of being matched loosely.
 */

import { ApiError } from "../http-utils.js";
import { OutboundError, type Send } from "./outbound.js";
import type { ConnectionTarget, WriteOutcome } from "./executor.js";

export const CALL_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type CallMethod = (typeof CALL_METHODS)[number];

/**
 * `path` keeps its query string: this is exactly what gets sent.
 *
 * `bodyText` is set only for a request the agent's machine sends (a token
 * connection): the body as the exact text that was hashed and will be sent
 * again, so both sides arrive at the same digest. `body` is then only for
 * showing the request to the approver.
 */
export type ApiCall = { method: CallMethod; path: string; body: unknown; bodyText?: string };
export type ApiMatch = { method: CallMethod | "*"; path: string };

const MAX_BODY = 32_768;
const PATH_RE = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,=:@/]|%[0-9A-Fa-f]{2})*$/;
const QUERY_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?[\]]|%[0-9A-Fa-f]{2})*$/;
const PATTERN_RE = /^(?:\/(?:\*|[A-Za-z0-9\-._~!$&'()+,=:@]+))+$/;
const OVERRIDE_KEYS = new Set(["_method", "x-http-method-override"]);

function bad(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

const isDot = (seg: string) => seg === "." || seg === "..";

function pathSegments(path: string): string[] {
  const raw = path.split("/").slice(1);
  if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
  return raw.map((part) => {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return bad("path has an invalid escape");
    }
    if (!seg || isDot(seg)) bad("path must not contain empty or dot segments");
    // eslint-disable-next-line no-control-regex
    if (/[/\\;%\u0000-\u001f\u007f]/.test(seg)) bad("path must not contain encoded separators");
    return seg.toLowerCase();
  });
}

/** JSON.parse rounds these silently, so the value sent would not be the one asked for. */
function hasUnsafeInteger(v: unknown): boolean {
  if (typeof v === "number") return Number.isInteger(v) && !Number.isSafeInteger(v);
  return typeof v === "object" && v !== null && Object.values(v).some(hasUnsafeInteger);
}

export function readApiCall(raw: { method?: unknown; path?: unknown; body?: unknown }): ApiCall {
  const method = typeof raw.method === "string" ? raw.method.toUpperCase() : "";
  if (!(CALL_METHODS as readonly string[]).includes(method)) bad("method must be POST, PUT, PATCH or DELETE");
  if (typeof raw.path !== "string" || raw.path.length > 2000) bad("path must be a string of at most 2000 characters");
  const cut = raw.path.indexOf("?");
  const path = cut < 0 ? raw.path : raw.path.slice(0, cut);
  const query = cut < 0 ? "" : raw.path.slice(cut + 1);
  if (!PATH_RE.test(path) || !QUERY_RE.test(query)) {
    bad("path must start with / and be URL-encoded, without a host or fragment");
  }
  pathSegments(path);
  for (const key of new URLSearchParams(query).keys()) {
    if (OVERRIDE_KEYS.has(key.toLowerCase())) bad(`query must not contain ${key}`);
  }
  const body = raw.body ?? null;
  if (body !== null) {
    if (typeof body !== "object") bad("body must be a JSON object or array");
    if (JSON.stringify(body).length > MAX_BODY) bad(`body must be at most ${MAX_BODY} characters`);
    if (hasUnsafeInteger(body)) bad("body has an integer too large to send exactly; use a string if the API accepts one");
    for (const key of Object.keys(body)) if (OVERRIDE_KEYS.has(key.toLowerCase())) bad(`body must not contain ${key}`);
  }
  return { method: method as CallMethod, path: raw.path, body };
}

export function readApiMatch(raw: unknown): ApiMatch {
  const m = (raw ?? {}) as Record<string, unknown>;
  const method = typeof m.method === "string" ? m.method.toUpperCase() : "";
  if (method !== "*" && !(CALL_METHODS as readonly string[]).includes(method)) {
    bad("match.method must be POST, PUT, PATCH, DELETE or *");
  }
  const path = typeof m.path === "string" && m.path.length > 1 ? m.path.replace(/\/$/, "") : "";
  if (path.length > 300 || !PATTERN_RE.test(path) || path.split("/").some(isDot)) {
    bad("match.path must look like /customers/*");
  }
  return { method: method as ApiMatch["method"], path };
}

/** A last `*` covers everything below it; any other `*` is one segment. */
export function matchesRule(match: ApiMatch, call: ApiCall): boolean {
  if (match.method !== "*" && match.method !== call.method) return false;
  const want = match.path.split("/").slice(1);
  const got = pathSegments(call.path.split("?")[0]);
  const deep = want[want.length - 1] === "*";
  if (deep ? got.length < want.length : got.length !== want.length) return false;
  return want.every((seg, i) => seg === "*" || seg.toLowerCase() === got[i]);
}

/** Whether a call reaches the endpoint an existing field-level action writes to. */
export function matchesTemplate(template: { method: string; path: string }, call: ApiCall): boolean {
  if (template.method !== call.method) return false;
  const want = template.path.replace(/(.)\/$/, "$1").split("/").slice(1);
  const got = pathSegments(call.path.split("?")[0]);
  return want.length === got.length && want.every((seg, i) => seg.includes("{") || seg.toLowerCase() === got[i]);
}

/** Most literal segments first, then an exact method over `*`. */
export function moreSpecific(a: ApiMatch, b: ApiMatch): number {
  const literals = (m: ApiMatch) => m.path.split("/").filter((s) => s && s !== "*").length;
  return literals(b) - literals(a) || Number(a.method === "*") - Number(b.method === "*");
}

export function callUrl(baseUrl: string, call: ApiCall): string {
  const href = baseUrl + call.path;
  const parsed = new URL(href);
  const base = new URL(baseUrl);
  if (
    parsed.origin !== base.origin ||
    parsed.pathname !== base.pathname.replace(/\/$/, "") + call.path.split("?")[0] ||
    parsed.hash
  ) {
    bad("path was rewritten");
  }
  return href;
}

/** Sends once. `response` is the business system's answer, credential removed. */
export async function executeCall(
  send: Send,
  conn: ConnectionTarget,
  call: ApiCall,
  idempotencyKey: string,
): Promise<{ outcome: WriteOutcome; response: string }> {
  const done = (status: WriteOutcome["status"], httpStatus: number | null, reason: string, response = "") => ({
    outcome: { status, httpStatus, reason },
    response,
  });
  try {
    const res = await send({
      url: callUrl(conn.baseUrl, call),
      method: call.method,
      headers: {
        [conn.authHeader]: conn.secret,
        Accept: "application/json",
        "Idempotency-Key": idempotencyKey,
        ...(call.body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(call.body === null ? {} : { body: JSON.stringify(call.body) }),
    });
    const response = res.body.split(conn.secret).join("***");
    if (res.status >= 200 && res.status < 300) return done("succeeded", res.status, "ok", response);
    if (res.status >= 400 && res.status < 500) return done("failed", res.status, "rejected_by_business_system", response);
    return done("unknown", res.status, "business_system_error", response);
  } catch (err) {
    if (err instanceof ApiError) return done("failed", null, "not_sent");
    if (err instanceof OutboundError && err.kind !== "uncertain") {
      return done("failed", null, err.kind === "blocked" ? "target_blocked" : "not_sent");
    }
    return done("unknown", null, "no_response");
  }
}
