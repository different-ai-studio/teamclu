import OpenApi, { Config, OpenApiRequest, Params } from "@alicloud/openapi-client";
import { RuntimeOptions } from "@alicloud/tea-util";
import { ApiError } from "../../http-utils.js";
import { appRoleName, orgDatabaseName } from "../../provisioning/pg-name.js";
import type { AppDataTarget } from "../../provisioning/app-data-db.js";
import { appsOpenApiCredentials, resolveAppsOss } from "./oss.js";

type RdsCall = (action: string, query: Record<string, string>) => Promise<any>;
interface RdsWindow { from: string; to: string }
interface RdsTarget { database: string; role: string; instanceId: string; host: string }

const METRICS = [
  ["cpu", "os.rcu_cpu_usage.total.avg", "%"],
  ["actual_rcu", "db.rcu.rcu_by_cpu.avg", "RCU"],
  ["memory", "os.mem_usage.total.avg", "%"],
  ["iops", "os.iops.total.avg", "count/s"],
  ["connections", "db.connections.total.avg", "count"],
  ["active_connections", "db.connections.active.avg", "count"],
  ["waiting_connections", "db.connections.waiting.avg", "count"],
  ["waiting_transactions", "db.transactions.waiting.avg", "count"],
] as const;

export function parseRdsWindow(query: { from: unknown; to: unknown }): RdsWindow {
  function minute(value: unknown): string {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::00)?Z$/.test(value)) {
      throw new ApiError(400, "validation_failed", "from and to must be UTC timestamps aligned to a minute");
    }
    const canonical = value.length === 17 ? value.slice(0, -1) + ":00Z" : value;
    const time = Date.parse(canonical);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== canonical.replace("Z", ".000Z")) {
      throw new ApiError(400, "validation_failed", "from and to must be valid UTC timestamps");
    }
    return canonical;
  }
  const from = minute(query.from);
  const to = minute(query.to);
  const duration = Date.parse(to) - Date.parse(from);
  if (duration < 120_000 || duration > 6 * 3_600_000) {
    throw new ApiError(400, "validation_failed", "the diagnostics window must be between two minutes and six hours");
  }
  return { from, to };
}

function finite(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function atInWindow(value: unknown, window: RdsWindow): string | null {
  if (typeof value !== "string") return null;
  const utc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "Z"
    : value;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(utc)) return null;
  const time = Date.parse(utc);
  if (!(time >= Date.parse(window.from) && time < Date.parse(window.to))) return null;
  return new Date(time).toISOString().replace(".000Z", "Z");
}

function classifyError(value: unknown): string {
  // ErrorInfo can contain statements, parameters, hostnames and arbitrary
  // RAISE text. Only return fixed reason codes, and inspect the first line.
  const message = typeof value === "string" ? value.split(/\r?\n/, 1)[0] : "";
  if (message.includes("canceling statement due to statement timeout")) return "statement_timeout";
  if (message.includes("canceling statement due to lock timeout")) return "lock_timeout";
  if (message.includes("canceling statement due to user request")) return "query_canceled";
  if (message.includes("terminating connection due to idle-in-transaction timeout")) return "idle_transaction_timeout";
  if (message.includes("deadlock detected")) return "deadlock";
  return "database_error";
}

const PAGE_SIZE = 100;
const MAX_PAGES = 3;

async function readPages<T>(load: (page: string) => Promise<{ rows: unknown; total: unknown }>, project: (row: any) => T | null) {
  const items: T[] = [];
  let scanned = 0;
  let partial = true;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { rows, total } = await load(String(page));
      if (!Array.isArray(rows) || finite(total) === null) break;
      for (const row of rows) {
        const projected = row && project(row);
        if (projected) items.push(projected);
      }
      scanned += rows.length;
      if (scanned >= Number(total)) {
        partial = false;
        break;
      }
      if (!rows.length) break;
    }
  } catch {
    // Upstream errors can echo provider payloads. Return only source status.
    return { items, status: items.length ? "partial" as const : "unavailable" as const };
  }
  return { items, status: partial ? (scanned ? "partial" as const : "unavailable" as const) : "available" as const };
}

export async function readRdsEvidence(target: RdsTarget, window: RdsWindow, call: RdsCall) {
  const DBInstanceId = target.instanceId;
  let instance: any;
  try {
    const result = await call("DescribeDBInstanceAttribute", { DBInstanceId });
    instance = result.Items?.DBInstanceAttribute?.[0];
  } catch {
    throw new ApiError(503, "rds_diagnostics_unavailable", "could not verify the shared RDS instance");
  }
  if (instance?.DBInstanceId !== DBInstanceId || instance.Engine !== "PostgreSQL"
      || instance.ConnectionString?.toLowerCase() !== target.host.toLowerCase()) {
    throw new ApiError(503, "rds_target_mismatch", "the configured App database endpoint does not match the RDS instance");
  }

  const rdsTime = {
    DBInstanceId,
    StartTime: window.from.replace(/:00Z$/, "Z"),
    EndTime: window.to.replace(/:00Z$/, "Z"),
  };
  const [performance, slow, errors] = await Promise.all([
    call("DescribeDBInstancePerformance", { ...rdsTime, Key: METRICS.map(([, key]) => key).join(",") }).catch(() => null),
    readPages(async PageNumber => {
      const reply = await call("DescribeSlowLogRecords", {
        InstanceId: DBInstanceId,
        StartTime: String(Date.parse(window.from)),
        EndTime: String(Date.parse(window.to)),
        PageNumber,
        PageSize: String(PAGE_SIZE),
        "Filters.1.Key": "dbName",
        "Filters.1.Value": target.database,
        "Filters.2.Key": "user",
        "Filters.2.Value": target.role,
      });
      if (String(reply.Code) !== "200") throw new Error("DAS slow log unavailable");
      return { rows: reply.Data?.Logs, total: reply.Data?.TotalRecords };
    }, row => {
      if (row.DBName !== target.database || row.AccountName !== target.role) return null;
      const at = atInWindow(row.QueryStartTime, window);
      if (!at) return null;
      const seconds = finite(row.QueryTimeSeconds);
      return {
        at,
        templateId: typeof row.SqlId === "string" ? row.SqlId : null,
        template: typeof row.Psql === "string" ? row.Psql.slice(0, 8_192) : null,
        sql: typeof row.SQLText === "string" ? row.SQLText.slice(0, 8_192) : null,
        durationMs: seconds === null ? null : seconds * 1_000,
      };
    }),
    readPages(async PageNumber => {
      const reply = await call("DescribeErrorLogs", { ...rdsTime, PageNumber, PageSize: String(PAGE_SIZE) });
      return { rows: reply.Items?.ErrorLog, total: reply.TotalRecordCount };
    }, row => {
      if (row.Database !== target.database || row.User !== target.role) return null;
      const at = atInWindow(row.CreateTime, window);
      return at ? { at, reason: classifyError(row.ErrorInfo) } : null;
    }),
  ]);

  const series = METRICS.map(([name, key, unit]) => {
    const keys = performance?.PerformanceKeys?.PerformanceKey;
    const values = Array.isArray(keys) ? keys.find(item => item.Key === key)?.Values?.PerformanceValue : null;
    const points: { at: string; value: number }[] = [];
    if (Array.isArray(values)) {
      for (const point of values) {
        const at = atInWindow(point.Date, window);
        const value = finite(point.Value);
        if (at && value !== null) points.push({ at, value });
      }
    }
    points.sort((a, b) => a.at.localeCompare(b.at));
    let interval = Infinity;
    for (let i = 1; i < points.length; i++) {
      const delta = Date.parse(points[i].at) - Date.parse(points[i - 1].at);
      if (delta > 0) interval = Math.min(interval, delta);
    }
    return { name, sourceKey: key, unit, granularitySeconds: Number.isFinite(interval) ? interval / 1_000 : null, points };
  });

  return {
    window,
    observedAt: new Date().toISOString(),
    metrics: {
      scope: "shared_rds_instance",
      source: "rds:DescribeDBInstancePerformance",
      instanceId: DBInstanceId,
      status: Array.isArray(performance?.PerformanceKeys?.PerformanceKey) ? "available" : "unavailable",
      series,
      unavailable: ["disk_latency"],
    },
    capacity: {
      scope: "shared_rds_instance",
      source: "rds:DescribeDBInstanceAttribute",
      min: finite(instance.ServerlessConfig?.ScaleMin),
      max: finite(instance.ServerlessConfig?.ScaleMax),
    },
    slow: { scope: "app_database_role", source: "das:DescribeSlowLogRecords", status: slow.status, samples: slow.items },
    errors: { scope: "app_database_role", source: "rds:DescribeErrorLogs", ...errors },
  };
}

export function resolveRdsCredentials(env: NodeJS.ProcessEnv) {
  const accessKeyId = env.APPS_RDS_ACCESS_KEY_ID?.trim();
  const accessKeySecret = env.APPS_RDS_ACCESS_KEY_SECRET?.trim();
  if (accessKeyId || accessKeySecret) {
    return accessKeyId && accessKeySecret ? { accessKeyId, accessKeySecret } : null;
  }
  if (env.APPS_ALIYUN_CREDENTIAL_MODE?.trim() !== "rrsa") return null;
  const { profile } = resolveAppsOss(env);
  return profile?.rrsa ? appsOpenApiCredentials(profile) : null;
}

export async function getAppRdsEvidence(target: AppDataTarget, env: NodeJS.ProcessEnv, window: RdsWindow) {
  const instanceId = env.APPS_RDS_INSTANCE_ID?.trim();
  const regionId = env.APPS_RDS_REGION?.trim() || env.APPS_REGION?.trim();
  const dbUrl = env.APPS_DB_APP_URL || env.APPS_DB_ADMIN_URL;
  const credentials = instanceId && resolveRdsCredentials(env);
  if (!instanceId || !regionId || !credentials || !dbUrl) {
    throw new ApiError(503, "rds_diagnostics_unavailable", "shared RDS diagnostics are not configured for this App infrastructure profile");
  }
  let host: string;
  try {
    host = new URL(dbUrl).hostname;
  } catch {
    throw new ApiError(503, "rds_diagnostics_unavailable", "invalid App database endpoint configuration");
  }
  const makeClient = (endpoint: string, region: string) => new OpenApi.default(new Config({
    endpoint, regionId: region, ...credentials, connectTimeout: 2_000, readTimeout: 4_000,
  }));
  const rds = makeClient("rds.aliyuncs.com", regionId);
  const das = makeClient("das.cn-shanghai.aliyuncs.com", "cn-shanghai");
  return readRdsEvidence({ database: orgDatabaseName(target.orgId), role: appRoleName(target.appId), instanceId, host }, window,
    async (action, query) => {
      const isDas = action === "DescribeSlowLogRecords";
      const result = await (isDas ? das : rds).callApi(new Params({
        action, version: isDas ? "2020-01-16" : "2014-08-15", protocol: "HTTPS",
        pathname: "/", method: isDas ? "POST" : "GET", authType: "AK",
        bodyType: "json", reqBodyType: "formData", style: "RPC",
      }), new OpenApiRequest(isDas ? { body: query } : { query: { ...query, RegionId: regionId } }), new RuntimeOptions({ autoretry: false }));
      return result.body;
    });
}
