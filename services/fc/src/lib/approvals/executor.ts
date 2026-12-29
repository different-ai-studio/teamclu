/**
 * Read the current value and perform the write for one approved request.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §4, §6
 */

import { ApiError } from "../http-utils.js";
import { OutboundError, type Send } from "./outbound.js";
import { locateFields, pickFields, renderBody, renderedRequestUrl, type RequestTemplate } from "./validation.js";

export type ConnectionTarget = { baseUrl: string; authHeader: string; secret: string };
export type WriteOutcome = { status: "succeeded" | "failed" | "unknown"; httpStatus: number | null; reason: string };

async function readJson(
  send: Send,
  conn: ConnectionTarget,
  tpl: RequestTemplate,
  params: Record<string, string | number>,
): Promise<unknown> {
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
  try {
    return JSON.parse(res.body);
  } catch {
    throw new ApiError(502, "approval_read_failed", "business system did not return JSON");
  }
}

export async function readCurrent(
  send: Send,
  conn: ConnectionTarget,
  tpl: RequestTemplate,
  params: Record<string, string | number>,
): Promise<Record<string, unknown>> {
  return pickFields(tpl.fields ?? {}, await readJson(send, conn, tpl, params));
}

export type ReadTestResult = {
  values: Record<string, unknown>;
  fields: Record<string, string>;
  missing: string[];
};

/** Same read as readCurrent, plus where the fields were found. Never writes. */
export async function testRead(
  send: Send,
  conn: ConnectionTarget,
  tpl: RequestTemplate,
  params: Record<string, string | number>,
): Promise<ReadTestResult> {
  const json = await readJson(send, conn, tpl, params);
  const located = locateFields(tpl.fields ?? {}, json);
  return { ...located, values: pickFields(located.fields, json) };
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
