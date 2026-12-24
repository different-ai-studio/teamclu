import { parse } from "libpg-query";
import { ApiError } from "../http-utils.js";

// Only these built-in scalar types (and types produced by the allowed built-ins)
// may reach the planner. User-defined types can run code through casts/I/O.
export const WORKBENCH_TYPES = new Map<number, string>([
  [16, "bool"], [17, "bytea"], [20, "int8"], [21, "int2"], [23, "int4"],
  [25, "text"], [114, "json"], [700, "float4"], [701, "float8"], [1042, "bpchar"],
  [1043, "varchar"], [1082, "date"], [1083, "time"], [1114, "timestamp"],
  [1184, "timestamptz"], [1186, "interval"], [1266, "timetz"], [1700, "numeric"],
  [2950, "uuid"], [3802, "jsonb"],
]);
const CAST_TYPES = new Set(WORKBENCH_TYPES.values());
const FUNCTIONS = new Set([
  "count", "min", "max", "sum", "avg", "round", "abs", "lower", "upper", "length", "date_trunc",
]);
const OPERATORS = new Set(["=", "<>", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/", "%"]);
const SYSTEM_COLUMNS = new Set(["tableoid", "xmin", "xmax", "cmin", "cmax", "ctid"]);

export function workbenchSqlRejected(): ApiError {
  return new ApiError(400, "sql_rejected", "enter one supported read-only SELECT for this app");
}

function reject(): never {
  throw workbenchSqlRejected();
}

type Ast = Record<string, any>;

export function quoteWorkbenchIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function ident(name: unknown): string {
  if (typeof name !== "string" || !name || Buffer.byteLength(name) > 63) reject();
  return quoteWorkbenchIdent(name);
}

function allow(node: Ast, fields: string[]) {
  if (Object.keys(node).some((key) => key !== "location" && !fields.includes(key))) reject();
}

function nodeType(node: Ast): [string, Ast] {
  const keys = Object.keys(node ?? {});
  if (keys.length !== 1) reject();
  return [keys[0], node[keys[0]]];
}

function names(values: Ast[]): string[] {
  if (!Array.isArray(values)) reject();
  return values.map((value) => {
    const [kind, field] = nodeType(value);
    if (kind !== "String" || typeof field.sval !== "string") reject();
    return field.sval;
  });
}

function builtin(values: Ast[], allowed: Set<string>) {
  const parts = names(values);
  const name = parts.at(-1);
  if (!name || !allowed.has(name) || (parts.length !== 1 && parts.join(".") !== `pg_catalog.${name}`)) reject();
  return `pg_catalog.${ident(name)}`;
}

interface SelectContext {
  schema: string;
  sources: Map<string, string>;
  references: ColumnReference[];
  outputNames: Set<string>;
  params: string[];
  nodes: number;
}

interface ColumnReference {
  qualifier?: string;
  name: string;
  outputName?: boolean;
}

function bind(ctx: SelectContext, value: string): string {
  ctx.params.push(value);
  return `$${ctx.params.length}`;
}

function constant(node: Ast, ctx: SelectContext): string {
  allow(node, ["ival", "fval", "sval", "boolval", "isnull"]);
  if (node.isnull) return "NULL";
  if (node.boolval) return node.boolval.boolval ? "TRUE" : "FALSE";
  if (node.sval) return bind(ctx, node.sval.sval ?? "");
  if (node.ival) return `${bind(ctx, String(node.ival.ival ?? 0))}::pg_catalog.int4`;
  if (node.fval) {
    const value = node.fval.fval as string;
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) reject();
    const int64 = /^-?\d{1,19}$/.test(value) && BigInt.asIntN(64, BigInt(value)) === BigInt(value);
    return `${bind(ctx, value)}::pg_catalog.${int64 ? "int8" : "numeric"}`;
  }
  return reject();
}

function column(node: Ast, ctx: SelectContext, star: boolean, orderByOutput: boolean): string {
  allow(node, ["fields"]);
  if (node.fields.length < 1 || node.fields.length > 2) reject();
  const parts: string[] = node.fields.map((field: Ast, index: number) => {
    const [kind, value] = nodeType(field);
    if (kind === "A_Star" && star && index === node.fields.length - 1) return "";
    if (kind !== "String" || SYSTEM_COLUMNS.has(value.sval)) reject();
    return value.sval;
  });
  const name = parts.at(-1)!;
  const qualifier = parts.length === 2 ? parts[0] : undefined;
  if (name || qualifier !== undefined) {
    ctx.references.push({ qualifier, name, outputName: orderByOutput && parts.length === 1 && ctx.outputNames.has(name) });
  }
  return parts.map(part => part === "" ? "*" : ident(part)).join(".");
}

function operator(node: Ast, ctx: SelectContext): string {
  allow(node, ["kind", "name", "lexpr", "rexpr"]);
  const [op, ...rest] = names(node.name);
  const lhs = node.lexpr ? expr(node.lexpr, ctx) : "";
  if (rest.length) reject();
  if (node.kind === "AEXPR_OP" && OPERATORS.has(op) && (lhs || op === "+" || op === "-")) {
    return `(${lhs} OPERATOR(pg_catalog.${op}) ${expr(node.rexpr, ctx)})`;
  }
  if (!lhs) reject();
  const like = { "~~": "LIKE", "!~~": "NOT LIKE", "~~*": "ILIKE", "!~~*": "NOT ILIKE" }[op];
  if (like && ["AEXPR_LIKE", "AEXPR_ILIKE"].includes(node.kind)) {
    return `(${lhs} ${like} ${expr(node.rexpr, ctx)})`;
  }
  if (node.kind === "AEXPR_IN" && ["=", "<>"].includes(op)) {
    const items = node.rexpr?.List?.items;
    if (!items?.length) reject();
    return `(${lhs} ${op === "=" ? "IN" : "NOT IN"} (${items.map((item: Ast) => expr(item, ctx)).join(", ")}))`;
  }
  if (node.kind === "AEXPR_BETWEEN" || node.kind === "AEXPR_NOT_BETWEEN") {
    const items = node.rexpr?.List?.items;
    if (items?.length !== 2) reject();
    const [start, end] = items.map((item: Ast) => expr(item, ctx));
    return `(${lhs} ${node.kind === "AEXPR_BETWEEN" ? "" : "NOT "}BETWEEN ${start} AND ${end})`;
  }
  return reject();
}

function call(node: Ast, ctx: SelectContext): string {
  allow(node, ["funcname", "args", "agg_star", "agg_distinct", "funcformat"]);
  if (node.funcformat !== "COERCE_EXPLICIT_CALL") reject();
  const fn = builtin(node.funcname, FUNCTIONS);
  if (node.agg_star && (fn !== 'pg_catalog."count"' || node.agg_distinct || node.args?.length)) reject();
  const args = node.agg_star ? "*" : (node.args ?? []).map((arg: Ast) => expr(arg, ctx)).join(", ");
  return `${fn}(${node.agg_distinct ? "DISTINCT " : ""}${args})`;
}

function expr(raw: Ast, ctx: SelectContext, star = false, orderByOutput = false): string {
  if (++ctx.nodes > 256) reject();
  const [kind, node] = nodeType(raw);
  switch (kind) {
    case "ColumnRef": return column(node, ctx, star, orderByOutput);
    case "A_Const": return constant(node, ctx);
    case "A_Expr": return operator(node, ctx);
    case "FuncCall": return call(node, ctx);
    case "BoolExpr": {
      allow(node, ["boolop", "args"]);
      const args = node.args.map((arg: Ast) => expr(arg, ctx));
      if (node.boolop === "NOT_EXPR" && args.length === 1) return `(NOT ${args[0]})`;
      if (node.boolop === "AND_EXPR" || node.boolop === "OR_EXPR") {
        return `(${args.join(node.boolop === "AND_EXPR" ? " AND " : " OR ")})`;
      }
      return reject();
    }
    case "NullTest": {
      allow(node, ["nulltesttype", "arg"]);
      const op = node.nulltesttype === "IS_NULL" ? "IS NULL" : "IS NOT NULL";
      return `(${expr(node.arg, ctx)} ${op})`;
    }
    case "TypeCast": {
      allow(node, ["typeName", "arg"]);
      allow(node.typeName, ["names", "typemod"]);
      if (node.typeName.typemod !== -1) reject();
      return `(${expr(node.arg, ctx)}::${builtin(node.typeName.names, CAST_TYPES)})`;
    }
    default: return reject();
  }
}

function from(raw: Ast, ctx: SelectContext): string {
  if (++ctx.nodes > 256) reject();
  const [kind, node] = nodeType(raw);
  if (kind === "RangeVar") {
    allow(node, ["schemaname", "relname", "inh", "relpersistence", "alias"]);
    if (node.schemaname !== undefined && node.schemaname !== ctx.schema) reject();
    if (node.alias) allow(node.alias, ["aliasname"]);
    const qualifier = node.alias?.aliasname ?? node.relname;
    if (ctx.sources.size >= 8 || ctx.sources.has(qualifier)) reject();
    ctx.sources.set(qualifier, node.relname);
    const alias = node.alias ? ` AS ${ident(node.alias.aliasname)}` : "";
    return `ONLY ${ident(ctx.schema)}.${ident(node.relname)}${alias}`;
  }
  if (kind === "JoinExpr") {
    allow(node, ["jointype", "larg", "rarg", "quals", "usingClause"]);
    const join = { JOIN_INNER: "INNER", JOIN_LEFT: "LEFT", JOIN_RIGHT: "RIGHT", JOIN_FULL: "FULL" }[node.jointype];
    if (!join) reject();
    const left = from(node.larg, ctx);
    const right = from(node.rarg, ctx);
    if (node.quals) return `(${left} ${join} JOIN ${right} ON ${expr(node.quals, ctx)})`;
    if (node.usingClause) return `(${left} ${join} JOIN ${right} USING (${names(node.usingClause).map(ident).join(", ")}))`;
    if (join === "INNER") return `(${left} CROSS JOIN ${right})`;
  }
  return reject();
}

function sortOrGroup(raw: Ast, ctx: SelectContext, orderByOutput = false): string {
  const positional = raw.A_Const?.ival;
  if (positional) return String(positional.ival ?? 0);
  return expr(raw, ctx, false, orderByOutput);
}

function order(raw: Ast, ctx: SelectContext): string {
  const [kind, node] = nodeType(raw);
  if (kind !== "SortBy") reject();
  allow(node, ["node", "sortby_dir", "sortby_nulls"]);
  const direction = { SORTBY_ASC: " ASC", SORTBY_DESC: " DESC", SORTBY_DEFAULT: "" }[node.sortby_dir];
  const nulls = { SORTBY_NULLS_FIRST: " NULLS FIRST", SORTBY_NULLS_LAST: " NULLS LAST", SORTBY_NULLS_DEFAULT: "" }[node.sortby_nulls];
  if (direction === undefined || nulls === undefined) reject();
  return `${sortOrGroup(node.node, ctx, true)}${direction}${nulls}`;
}

/** Compile a closed AST subset to server-owned SQL. The submitted SQL is never sent to PostgreSQL. */
export async function compileWorkbenchSelect(sql: string, schema: string) {
  let parsed: Awaited<ReturnType<typeof parse>>;
  try {
    parsed = await parse(sql);
  } catch {
    return reject();
  }
  if (parsed.stmts.length !== 1) reject();
  const [kind, node] = nodeType(parsed.stmts[0].stmt);
  if (kind !== "SelectStmt") reject();
  allow(node, ["distinctClause", "targetList", "fromClause", "whereClause", "groupClause",
    "havingClause", "sortClause", "limitOffset", "limitCount", "limitOption", "op"]);
  if (node.op !== "SETOP_NONE" || node.limitOption === "LIMIT_OPTION_WITH_TIES" || !node.targetList?.length) reject();
  if (node.distinctClause && (node.distinctClause.length !== 1 || Object.keys(node.distinctClause[0]).length)) reject();
  const ctx: SelectContext = {
    schema, sources: new Map(), references: [], outputNames: new Set(), params: [], nodes: 0,
  };
  const projection = node.targetList.map((raw: Ast) => {
    const [targetKind, target] = nodeType(raw);
    if (targetKind !== "ResTarget") reject();
    allow(target, ["name", "val"]);
    if (target.name) ctx.outputNames.add(target.name);
    const value = expr(target.val, ctx, true);
    return target.name ? `${value} AS ${ident(target.name)}` : value;
  });
  const parts = [`SELECT${node.distinctClause ? " DISTINCT" : ""} ${projection.join(", ")}`];
  if (node.fromClause) parts.push(`FROM ${node.fromClause.map((item: Ast) => from(item, ctx)).join(", ")}`);
  if (node.whereClause) parts.push(`WHERE ${expr(node.whereClause, ctx)}`);
  if (node.groupClause) parts.push(`GROUP BY ${node.groupClause.map((item: Ast) => sortOrGroup(item, ctx)).join(", ")}`);
  if (node.havingClause) parts.push(`HAVING ${expr(node.havingClause, ctx)}`);
  if (node.sortClause) parts.push(`ORDER BY ${node.sortClause.map((item: Ast) => order(item, ctx)).join(", ")}`);
  if (node.limitCount) parts.push(`LIMIT ${expr(node.limitCount, ctx)}`);
  if (node.limitOffset) parts.push(`OFFSET ${expr(node.limitOffset, ctx)}`);
  return {
    text: parts.join(" "), params: ctx.params, tables: [...new Set(ctx.sources.values())],
    sources: ctx.sources, references: ctx.references,
  };
}
