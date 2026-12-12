import { ApiError } from "../http-utils.js";
import type { AppDataTableInfo } from "./app-data-db.js";

export const MAX_APP_SQL_BYTES = 16 * 1024;
// A JSON string can encode an ASCII byte as a six-byte Unicode escape.
export const MAX_APP_SQL_BODY_BYTES = 6 * MAX_APP_SQL_BYTES + 1024;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type AppDataSqlInput = {
  operationId: string;
  mode: "query" | "estimate";
  sql: string;
};

export type AppDataSqlResult =
  | { mode: "query"; columns: string[]; rows: (string | null)[][]; truncated: boolean; elapsedMs: number }
  | { mode: "estimate"; plan: unknown[]; elapsedMs: number };

export type AppDataTableDetails = {
  table: AppDataTableInfo;
  indexes: { name: string; definition: string }[];
};

export function parseAppDataSqlOperationId(value: unknown): string {
  if (typeof value !== "string" || value.length !== 36 || !OPERATION_ID.test(value)) {
    throw new ApiError(400, "validation_failed", "operationId must be a version 4 UUID");
  }
  return value.toLowerCase();
}

export function parseAppDataSql(body: unknown): AppDataSqlInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)
    || Object.keys(body).some((key) => !["operationId", "mode", "sql"].includes(key))) {
    throw new ApiError(400, "validation_failed", "provide operationId, mode, and sql");
  }

  const { operationId, mode, sql } = body as Record<string, unknown>;
  if (mode !== "query" && mode !== "estimate") {
    throw new ApiError(400, "validation_failed", "mode must be query or estimate");
  }
  if (typeof sql !== "string" || Buffer.byteLength(sql) > MAX_APP_SQL_BYTES
    || !sql.trim() || /[\0\uD800-\uDFFF]/u.test(sql)) {
    throw new ApiError(400, "validation_failed", "sql must be nonempty UTF-8 text of at most 16 KiB");
  }
  return { operationId: parseAppDataSqlOperationId(operationId), mode, sql };
}
