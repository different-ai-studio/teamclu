// Thin zero-dependency `psql` runner for migration scripts.
// Uses execFileSync with stdin SQL so secrets never appear in process argv.

import { execFileSync } from "node:child_process";
import fs from "node:fs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readOrgIdsFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const ids = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line.replace(/#.*$/, "").trim();
    if (!cleaned) continue;
    if (!UUID_RE.test(cleaned)) {
      throw new Error(`Invalid org UUID in ${filePath}: ${JSON.stringify(cleaned)}`);
    }
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      ids.push(lower);
    }
  }
  if (ids.length === 0) {
    throw new Error(`No org UUIDs found in ${filePath}`);
  }
  return ids;
}

export function uuidArrayLiteral(uuids) {
  return `ARRAY[${uuids.map((u) => `'${u}'::uuid`).join(",")}]`;
}

export function sqlQuoteIdent(ident) {
  return `"${String(ident).replaceAll('"', '""')}"`;
}

export function psqlQueryJson(connUrl, sql, { readOnly = true } = {}) {
  const wrapped = readOnly
    ? `SET default_transaction_read_only = on;\nSELECT coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb)::text FROM (\n${sql}\n) q;`
    : `SELECT coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb)::text FROM (\n${sql}\n) q;`;
  const out = execFileSync(
    "psql",
    [connUrl, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-t", "-A"],
    {
      input: wrapped,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || "10" },
    },
  );
  const trimmed = out.trim();
  if (!trimmed) return [];
  return JSON.parse(trimmed);
}

export function psqlExec(connUrl, sql) {
  return execFileSync(
    "psql",
    [connUrl, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-t", "-A"],
    {
      input: sql,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || "10" },
    },
  );
}

export function fetchTableColumns(connUrl, schema, table) {
  const rows = psqlQueryJson(
    connUrl,
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, is_generated
       FROM information_schema.columns
      WHERE table_schema = '${schema}' AND table_name = '${table}'
      ORDER BY ordinal_position`,
  );
  return rows;
}

export function listSchemaBaseTables(connUrl, schema) {
  const rows = psqlQueryJson(
    connUrl,
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = '${schema}' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}
