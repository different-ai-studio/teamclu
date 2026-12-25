/**
 * Read the current value and perform the write for one approved request.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §4, §6
 */

import { ApiError } from "../http-utils.js";
import { OutboundError, type Send } from "./outbound.js";
import { pickFields, renderBody, renderedRequestUrl, type RequestTemplate } from "./validation.js";

export type ConnectionTarget = { baseUrl: string; authHeader: string; secret: string };
export type WriteOutcome = { status: "succeeded" | "failed" | "unknown"; httpStatus: number | null; reason: string };

export async function readCurrent(
  send: Send,
  conn: ConnectionTarget,
  tpl: RequestTemplate,
  params: Record<string, string | number>,
): Promise<Record<string, unknown>> {
  let res;
  try {
    res = await send({
      url: renderedRequestUrl(conn.baseUrl, tpl.path, params),
      method: "GET",
      headers: { [conn.authHeader]: conn.secret, Accept: "application/json" },
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const why = err instanceof OutboundError && err.kind === "blocked" ? "target is blocked" : "no answer";
    throw new ApiError(502, "approval_read_failed", `business system read failed: ${why}`);
  }
  if (res.status < 200 || res.status >= 300 || res.truncated) {
    throw new ApiError(502, "approval_read_failed", `business system answered ${res.status}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    throw new ApiError(502, "approval_read_failed", "business system did not return JSON");
  }
  return pickFields(tpl.fields ?? {}, json);
}

export async function executeWrite(
  send: Send,
  conn: ConnectionTarget,
  tpl: RequestTemplate,
  params: Record<string, string | number>,
  requestId: string,
): Promise<WriteOutcome> {
  try {
    const res = await send({
      url: renderedRequestUrl(conn.baseUrl, tpl.path, params),
      method: tpl.method,
      headers: {
        [conn.authHeader]: conn.secret,
        "Content-Type": "application/json",
        "Idempotency-Key": requestId,
      },
      body: JSON.stringify(renderBody(tpl.body ?? {}, params)),
    });
    if (res.status >= 200 && res.status < 300) return { status: "succeeded", httpStatus: res.status, reason: "ok" };
    if (res.status >= 400 && res.status < 500) {
      return { status: "failed", httpStatus: res.status, reason: "rejected_by_business_system" };
    }
    return { status: "unknown", httpStatus: res.status, reason: "business_system_error" };
  } catch (err) {
    if (err instanceof ApiError) {
      return { status: "failed", httpStatus: null, reason: "not_sent" };
    }
    if (err instanceof OutboundError && err.kind !== "uncertain") {
      return { status: "failed", httpStatus: null, reason: err.kind === "blocked" ? "target_blocked" : "not_sent" };
    }
    return { status: "unknown", httpStatus: null, reason: "no_response" };
  }
}
