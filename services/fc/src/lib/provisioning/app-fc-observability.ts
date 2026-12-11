import { createHash } from "node:crypto";

import type { SlsRow } from "../app-platform/aliyun/sls.js";
import type { LogsOps } from "../app-platform/provider.js";
import { ApiError } from "../http-utils.js";
import { safeRequestPath, requestLogTopic } from "./app-logs.js";

const kinds = ["invocations", "instance-metrics", "instance-events"] as const;
type Kind = typeof kinds[number];
const MAX_WINDOW_SECONDS = 14 * 86400;
const SCAN_BUDGET = 1000;
const SLS_PAGE_SIZE = 100;

export const APP_FC_QUERY_KEYS = [
  "kind", "from", "to", "limit", "cursor", "instanceId", "requestId",
  "path", "statusCode", "coldStart", "minExecutionMs", "qualifier", "eventType",
] as const;
type RawQuery = Partial<Record<typeof APP_FC_QUERY_KEYS[number], string | null>>;

function invalid(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

function epochSeconds(value: string | null | undefined, field: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.0+)?(Z|[+-]\d{2}:\d{2})$/.exec(value ?? "");
  if (!match) return invalid(`${field} must be a whole-second RFC 3339 timestamp`);
  const date = Date.parse(`${match[1]}T${match[2]}Z`);
  const time = Date.parse(value!);
  if (!Number.isFinite(date) || !Number.isFinite(time) || time < 0 ||
      new Date(date).toISOString().slice(0, 19) !== `${match[1]}T${match[2]}`) {
    return invalid(`${field} must be a valid whole-second RFC 3339 timestamp`);
  }
  return time / 1000;
}

function readNumber(value: string | undefined | null) {
  if (!value?.trim()) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function readBoolean(value: string | undefined | null) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

export function parseAppFcQuery(query: RawQuery) {
  const kind = kinds.find((choice) => choice === query.kind);
  if (!kind) return invalid(`kind must be one of ${kinds.join(", ")}`);
  const from = epochSeconds(query.from, "from");
  const to = epochSeconds(query.to, "to");
  if (from >= to || to - from > MAX_WINDOW_SECONDS) return invalid("the window must span between one second and 14 days");
  const limit = query.limit == null ? 50 : readNumber(query.limit);
  if (limit === undefined || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return invalid("limit must be an integer from 1 to 100");
  }
  for (const key of ["instanceId", "requestId", "path", "qualifier", "eventType"] as const) {
    const value = query[key];
    if (value != null && (!value.trim() || value.length > 1024 || /[\u0000-\u001f]/.test(value))) {
      return invalid(`${key} must be a non-empty string of at most 1024 characters`);
    }
  }
  if (kind !== "invocations" &&
      [query.requestId, query.path, query.statusCode, query.coldStart, query.minExecutionMs, query.qualifier].some((value) => value != null)) {
    return invalid("request filters require kind=invocations");
  }
  if (query.eventType != null && kind !== "instance-events") return invalid("eventType requires kind=instance-events");
  if (query.path != null && (!query.path.startsWith("/") || /[?#]/.test(query.path))) {
    return invalid("path must start with / and omit query and fragment");
  }
  const statusCode = readNumber(query.statusCode);
  if (query.statusCode != null && (statusCode === undefined || !Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599)) {
    return invalid("statusCode must be an integer from 100 to 599");
  }
  const minExecutionMs = readNumber(query.minExecutionMs);
  if (query.minExecutionMs != null && (minExecutionMs === undefined || minExecutionMs < 0)) {
    return invalid("minExecutionMs must be a non-negative number");
  }
  const coldStart = readBoolean(query.coldStart);
  if (query.coldStart != null && coldStart === undefined) return invalid("coldStart must be true or false");
  return {
    kind, from, to, limit, cursor: query.cursor ?? null,
    filters: {
      instanceId: query.instanceId ?? undefined, requestId: query.requestId ?? undefined,
      path: query.path ?? undefined, statusCode, coldStart, minExecutionMs,
      qualifier: query.qualifier ?? undefined, eventType: query.eventType ?? undefined,
    },
  };
}

type AppFcQuery = ReturnType<typeof parseAppFcQuery>;

function iso(ms: number | undefined) {
  return ms !== undefined && ms > 0 && ms <= 8.64e15
    ? new Date(ms).toISOString()
    : undefined;
}

function numericFields<K extends string>(row: SlsRow, keys: readonly K[]) {
  const fields = keys.map((key) => [key, readNumber(row[key])] as const);
  return Object.fromEntries(fields.filter(([, value]) => value !== undefined)) as Partial<Record<K, number>>;
}

function normalize(row: SlsRow, kind: Kind) {
  const seconds = readNumber(row.__time__);
  const ts = iso(seconds === undefined ? undefined : seconds * 1000);
  if (!ts) return null;
  const instanceId = row.instanceID || row.instanceId;
  if (kind === "instance-metrics") {
    const metricInstance = instanceId || row.hostname;
    if (!metricInstance) return null;
    return {
      kind, ts, instanceId: metricInstance,
      ...numericFields(row, [
        "agePeriodSeconds", "cpuPercent", "cpuQuotaPercent", "memoryUsageMB", "memoryLimitMB",
        "concurrentRequests", "rxBytes", "txBytes", "rxTotalBytes", "txTotalBytes",
      ]),
    };
  }
  if (kind === "instance-events") {
    const eventType = row.eventType || row.eventName || row.event || row.instanceEvent;
    if (!eventType || !instanceId) return null;
    return {
      kind, ts: iso(readNumber(row.eventTimestamp ?? row.timestamp)) ?? ts, instanceId, eventType,
      ...(row.reason || row.eventReason ? { reason: row.reason || row.eventReason } : {}),
    };
  }
  if (!row.requestId) return null;

  const start = readNumber(row.invocationStartTimestamp);
  const started = readNumber(row.invokeFunctionStartTimestamp);
  const end = readNumber(row.invocationEndTimestamp ?? row.invokeFunctionEndTimestamp);
  const invokeLatency = readNumber(row.invokeFunctionLatencyMs);
  const durationMs = readNumber(row.durationMs);
  const executionMs = invokeLatency ?? durationMs;
  const estimatedEnd = started !== undefined && invokeLatency !== undefined ? started + invokeLatency : undefined;
  const route = safeRequestPath(row.requestURI)?.split("?")[0];
  const path = route?.startsWith("/") ? route : undefined;
  return {
    kind, ts, requestId: row.requestId, instanceId: instanceId || undefined,
    startedAt: iso(start ?? started), executionStartedAt: iso(started),
    endedAt: iso(end ?? estimatedEnd), endEstimated: end === undefined && estimatedEnd !== undefined ? true : undefined,
    scheduleMs: readNumber(row.scheduleLatencyMs), executionMs,
    durationMs, method: row.method || undefined, path,
    statusCode: readNumber(row.statusCode), coldStart: readBoolean(row.isColdStart),
    coldStartMs: readNumber(row.coldStartLatencyMs),
    functionError: readBoolean(row.hasFunctionError), errorType: row.errorType || undefined,
    qualifier: row.qualifier || undefined, versionId: row.versionId || undefined,
    invocationType: row.invocationType || undefined, retryCount: readNumber(row.retryCount),
    ...numericFields(row, ["memoryUsageMB", "memoryMB"]),
  };
}

type Entry = NonNullable<ReturnType<typeof normalize>>;
type Status = "ok" | "no_data" | "not_collected" | "partial";

function matches(item: Entry, filter: AppFcQuery["filters"]) {
  if (filter.instanceId !== undefined && item.instanceId !== filter.instanceId) return false;
  if (item.kind === "instance-events") return filter.eventType === undefined || item.eventType === filter.eventType;
  if (item.kind !== "invocations") return true;
  return (filter.requestId === undefined || filter.requestId === item.requestId) &&
    (filter.path === undefined || filter.path === item.path) &&
    (filter.statusCode === undefined || filter.statusCode === item.statusCode) &&
    (filter.coldStart === undefined || filter.coldStart === item.coldStart) &&
    (filter.qualifier === undefined || filter.qualifier === item.qualifier) &&
    (filter.minExecutionMs === undefined || (item.executionMs ?? -1) >= filter.minExecutionMs);
}

export function appFcPage(
  query: AppFcQuery,
  status: Status,
  items: Entry[] = [],
  nextCursor: string | null = null,
  partialReason?: "scan_budget" | "sls_incomplete",
) {
  return {
    kind: query.kind, from: new Date(query.from * 1000).toISOString(),
    to: new Date(query.to * 1000).toISOString(), status, items,
    truncated: status === "partial", nextCursor,
    ...(partialReason ? { partialReason } : {}),
  };
}

export function makeAppFcObservabilityReader(ops: Pick<LogsOps, "fetchLogPage">) {
  return async (functionName: string, query: AppFcQuery) => {
    const { kind, from, to, filters, limit, cursor } = query;
    const topic = kind === "invocations" ? requestLogTopic(functionName)
      : `${kind === "instance-events" ? "FCInstanceEvents" : "FCInstanceMetrics"}:/${functionName}`;
    const fingerprint = createHash("sha256").update(JSON.stringify([topic, from, to, filters])).digest("base64url");
    let offset = 0;
    if (cursor !== null) {
      const match = /^([0-9]{1,9})\.([\w-]{43})$/.exec(cursor);
      if (!match || match[2] !== fingerprint) return invalid("cursor does not match this window and filters");
      offset = Number(match[1]);
    }
    const items: Entry[] = [];
    const scanEnd = offset + SCAN_BUDGET;
    const next = () => `${offset}.${fingerprint}`;
    while (offset < scanEnd) {
      const line = Math.min(SLS_PAGE_SIZE, scanEnd - offset);
      const request = { topic, from, to, offset, line };
      let page = await ops.fetchLogPage(request);
      if (!page.complete) page = await ops.fetchLogPage(request);
      if (!page.complete) return appFcPage(query, "partial", items, null, "sls_incomplete");
      if (page.rows.length === 0) return appFcPage(query, items.length ? "ok" : "no_data", items);
      const nextProviderOffset = offset + line;
      for (const row of page.rows) {
        // Never return another app's row, even if an upstream query is misconfigured.
        const item = row.__topic__ === topic ? normalize(row, kind) : null;
        if (item && matches(item, filters)) {
          if (items.length === limit) return appFcPage(query, "ok", items, next());
          items.push(item);
        }
        offset++;
      }
      // SLS search pages advance by the requested line count, even when short.
      offset = nextProviderOffset;
    }
    return appFcPage(query, "partial", items, next(), "scan_budget");
  };
}
