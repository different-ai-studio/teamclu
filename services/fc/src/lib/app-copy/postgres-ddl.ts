import { parse } from "libpg-query";
import { ApiError } from "../http-utils.js";
import type { SchemaObject } from "./postgres-catalog.js";

export function unsupported(reason: string): never {
  throw new ApiError(422, "app_copy_schema_unsupported", `Unsupported database schema: ${reason}.`);
}

const STATEMENT_BY_KIND: Record<SchemaObject["kind"], string> = {
  enum: "CreateEnumStmt", sequence: "CreateSeqStmt", table: "CreateStmt",
  ownership: "AlterSeqStmt", constraint: "AlterTableStmt", index: "IndexStmt", view: "ViewStmt",
};

// Catalog dependencies identify statically bound objects. Some built-ins accept
// object names or SQL as text and resolve them later instead, so only allow
// vetted scalar/aggregate calls and statically resolved local nextval operands.
const COPY_FUNCTIONS = new Set([
  "abs", "avg", "bool_and", "bool_or", "btrim", "ceil", "char_length", "clock_timestamp",
  "concat", "concat_ws", "count", "date_part", "date_trunc", "floor", "gen_random_uuid",
  "json_agg", "json_build_array", "json_build_object", "jsonb_agg", "jsonb_build_array", "jsonb_build_object",
  "length", "lower", "ltrim", "max", "min", "now", "octet_length", "replace", "round", "rtrim",
  "statement_timestamp", "string_agg", "sum", "transaction_timestamp", "upper",
]);
const REFERENCE_TYPES = new Set([
  "oid", "regclass", "regcollation", "regconfig", "regdictionary", "regnamespace", "regoper",
  "regoperator", "regproc", "regprocedure", "regrole", "regtype",
]);

type Node = Record<string, unknown>;
const node = (value: unknown): Node =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Node : {};
const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(part => String(node(node(part).String).sval ?? "")) : [];
const builtin = (parts: string[]) => parts.length === 1 || (parts.length === 2 && parts[0] === "pg_catalog");
const castType = (cast: Node) => names(node(cast.typeName).names);

function validateAst(value: unknown, sequences: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach(part => validateAst(part,sequences));
    return;
  }
  const record = node(value);
  if (record.schemaname || record.catalogname) unsupported("qualified relation");
  if (record.FuncCall) {
    const call = node(record.FuncCall);
    const parts = names(call.funcname);
    const fn = parts.at(-1) ?? "";
    if (!builtin(parts)) unsupported("function dependency");
    if (fn === "nextval") {
      const arg = Array.isArray(call.args) && call.args.length === 1 ? node(call.args[0]) : {};
      if (castType(node(arg.TypeCast)).at(-1) !== "regclass") unsupported("late-bound sequence");
    } else if (!COPY_FUNCTIONS.has(fn)) unsupported("function dependency");
  }
  if (record.TypeCast) {
    const cast = node(record.TypeCast);
    const parts = castType(cast);
    if (REFERENCE_TYPES.has(parts.at(-1) ?? "")) {
      const constant = node(node(node(cast.arg).A_Const).sval).sval;
      if (!builtin(parts) || parts.at(-1) !== "regclass" || typeof constant !== "string"
        || !sequences.has(constant) || node(cast.typeName).arrayBounds) unsupported("late-bound catalog reference");
    }
  }
  Object.values(record).forEach(part => validateAst(part,sequences));
}

export async function validateSchemaDdl(objects: SchemaObject[]): Promise<void> {
  const sequences = new Set<string>();
  for (const {kind,name} of objects) if (kind === "sequence") {
    sequences.add('"' + name.replaceAll('"', '""') + '"');
    if (/^[a-z_][a-z0-9_$]*$/.test(name)) sequences.add(name);
  }
  for (const object of objects) {
    let statements: { stmt: unknown }[];
    try {
      statements = (await parse(object.ddl)).stmts;
    } catch {
      unsupported("definition syntax");
    }
    const statement = node(statements[0]?.stmt);
    if (statements.length !== 1 || Object.keys(statement).length !== 1 || !statement[STATEMENT_BY_KIND[object.kind]]) {
      unsupported("definition statement");
    }
    validateAst(statement,sequences);
  }
}
