/**
 * Skill approvals — config and param validation.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §5, §6.2
 *
 * Params only ever reach the business system through renderPath/renderBody,
 * which encode them; a template can name declared params and nothing else.
 */

import { ApiError } from "../http-utils.js";

export type ParamField = {
  name: string;
  label: string;
  type: "string" | "integer";
  required: boolean;
  pattern?: string;
  maxLength?: number;
};

export type RequestTemplate = {
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  body?: Record<string, string>;
  fields?: Record<string, string>;
};

export type ActionWrite = {
  name: string;
  connectionId: string;
  params: ParamField[];
  readRequest: RequestTemplate;
  writeRequest: RequestTemplate;
  status: "active" | "inactive";
};

export type ConnectionWrite = {
  name: string;
  baseUrl: string;
  authHeader: string;
  secret: string | null;
  status: "active" | "inactive";
};

const CODE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_]{0,63})\}/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set([
  "host", "content-length", "content-type", "transfer-encoding", "connection", "idempotency-key",
]);
const MAX_PARAMS = 20;

function bad(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function skipEscape(pattern: string, i: number): number {
  return Math.min(pattern.length, i + 2);
}

function readQuantifier(pattern: string, i: number): { len: number; unbounded: boolean } | null {
  const c = pattern[i];
  if (c === "*" || c === "+") return { len: 1, unbounded: true };
  if (c === "?") return { len: 1, unbounded: false };
  if (c !== "{") return null;
  const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
  if (!m) return null;
  return { len: m[0].length, unbounded: m[2] !== undefined && (m[3] === undefined || m[3] === "") };
}

function consumeQuantifier(pattern: string, i: number): { next: number; unbounded: boolean } {
  const q = readQuantifier(pattern, i);
  if (!q) return { next: i, unbounded: false };
  let next = i + q.len;
  if (pattern[next] === "?") next += 1;
  return { next, unbounded: q.unbounded };
}

/** True when a quantified group itself contains an unbounded quantifier, e.g. `(a+)+`. */
function hasNestedQuantifier(pattern: string): boolean {
  type Frame = { sawUnbounded: boolean };
  const stack: Frame[] = [{ sawUnbounded: false }];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "\\") {
      i = skipEscape(pattern, i);
      continue;
    }
    if (c === "[") {
      i += 1;
      if (pattern[i] === "^") i += 1;
      if (pattern[i] === "]") i += 1;
      while (i < pattern.length && pattern[i] !== "]") {
        i = pattern[i] === "\\" ? skipEscape(pattern, i) : i + 1;
      }
      if (pattern[i] === "]") i += 1;
      const q = consumeQuantifier(pattern, i);
      if (q.unbounded) stack[stack.length - 1].sawUnbounded = true;
      i = q.next;
      continue;
    }
    if (c === "(") {
      stack.push({ sawUnbounded: false });
      i += 1;
      if (pattern[i] === "?") {
        i += 1;
        if (pattern[i] === "<") {
          i += 1;
          if (pattern[i] === "=" || pattern[i] === "!") i += 1;
        } else if (pattern[i] === ":" || pattern[i] === "=" || pattern[i] === "!") {
          i += 1;
        }
      }
      continue;
    }
    if (c === ")") {
      const frame = stack.pop() ?? { sawUnbounded: false };
      if (stack.length === 0) stack.push({ sawUnbounded: false });
      i += 1;
      const q = consumeQuantifier(pattern, i);
      if (q.next !== i) {
        if (frame.sawUnbounded && q.unbounded) return true;
        if (q.unbounded || frame.sawUnbounded) stack[stack.length - 1].sawUnbounded = true;
      } else if (frame.sawUnbounded) {
        stack[stack.length - 1].sawUnbounded = true;
      }
      i = q.next;
      continue;
    }
    i += 1;
    const q = consumeQuantifier(pattern, i);
    if (q.unbounded) stack[stack.length - 1].sawUnbounded = true;
    i = q.next;
  }
  return false;
}

function readHex(pattern: string, i: number, n: number): number {
  if (i + n > pattern.length) return -1;
  for (let k = 0; k < n; k++) {
    const c = pattern.charCodeAt(i + k);
    const hex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!hex) return -1;
  }
  return i + n;
}

function consumeEscape(pattern: string, i: number, field: string, inClass: boolean): number {
  if (pattern[i] !== "\\" || i + 1 >= pattern.length) bad(`${field} is not an allowed param pattern`);
  const n = pattern[i + 1];
  if (n >= "0" && n <= "9") bad(`${field} is not an allowed param pattern`);
  if (n === "k") bad(`${field} is not an allowed param pattern`);
  if (n === "x") {
    const end = readHex(pattern, i + 2, 2);
    if (end < 0) bad(`${field} is not an allowed param pattern`);
    return end;
  }
  if (n === "u") {
    if (pattern[i + 2] === "{") {
      let j = i + 3;
      let digits = 0;
      while (j < pattern.length && /[0-9A-Fa-f]/.test(pattern[j])) {
        digits += 1;
        j += 1;
      }
      if (!digits || pattern[j] !== "}") bad(`${field} is not an allowed param pattern`);
      return j + 1;
    }
    const end = readHex(pattern, i + 2, 4);
    if (end < 0) bad(`${field} is not an allowed param pattern`);
    return end;
  }
  if (n === "c") {
    if (i + 2 >= pattern.length || !/[A-Za-z]/.test(pattern[i + 2])) bad(`${field} is not an allowed param pattern`);
    return i + 3;
  }
  if (!inClass && (n === "p" || n === "P") && pattern[i + 2] === "{") {
    bad(`${field} is not an allowed param pattern`);
  }
  return i + 2;
}

function consumeCharClass(pattern: string, i: number, field: string): number {
  if (pattern[i] !== "[") bad(`${field} is not an allowed param pattern`);
  i += 1;
  if (pattern[i] === "^") i += 1;
  let saw = false;
  if (pattern[i] === "]") {
    i += 1;
    saw = true;
  }
  while (i < pattern.length && pattern[i] !== "]") {
    if (pattern[i] === "\\") i = consumeEscape(pattern, i, field, true);
    else i += 1;
    saw = true;
  }
  if (pattern[i] !== "]" || !saw) bad(`${field} is not an allowed param pattern`);
  return i + 1;
}

function consumeSubsetQuantifier(
  pattern: string,
  i: number,
  field: string,
): { next: number; unbounded: boolean } {
  const c = pattern[i];
  if (c === "?" || c === "*" || c === "+") {
    if (pattern[i + 1] === "?") bad(`${field} is not an allowed param pattern`);
    return { next: i + 1, unbounded: c === "*" || c === "+" };
  }
  if (c !== "{") return { next: i, unbounded: false };
  const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
  if (!m) bad(`${field} is not an allowed param pattern`);
  const next = i + m[0].length;
  if (pattern[next] === "?") bad(`${field} is not an allowed param pattern`);
  return { next, unbounded: m[2] !== undefined && (m[3] === undefined || m[3] === "") };
}

/** Phase-1 patterns are a linear-time subset: no groups, alternation, lookaround or backreferences. */
function assertLinearParamPattern(pattern: string, field: string): void {
  let i = 0;
  let lastWasAtom = false;
  let unboundedCount = 0;
  const takeQuantifier = (at: number): number => {
    const q = consumeSubsetQuantifier(pattern, at, field);
    if (q.next === at) return at;
    if (q.unbounded) {
      unboundedCount += 1;
      if (unboundedCount > 1) bad(`${field} is not an allowed param pattern`);
    }
    return q.next;
  };
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "(" || c === ")" || c === "|" || c === "^" || c === "$") {
      bad(`${field} is not an allowed param pattern`);
    }
    if (c === "\\") {
      i = consumeEscape(pattern, i, field, false);
      lastWasAtom = true;
    } else if (c === "[") {
      i = consumeCharClass(pattern, i, field);
      lastWasAtom = true;
    } else if (c === ".") {
      i += 1;
      lastWasAtom = true;
    } else if (c === "?" || c === "*" || c === "+" || c === "{") {
      if (!lastWasAtom) bad(`${field} is not an allowed param pattern`);
      i = takeQuantifier(i);
      lastWasAtom = false;
      continue;
    } else if (c === "}" || c === "]") {
      bad(`${field} is not an allowed param pattern`);
    } else {
      i += 1;
      lastWasAtom = true;
    }
    if (lastWasAtom) {
      const next = takeQuantifier(i);
      if (next !== i) {
        i = next;
        lastWasAtom = false;
      }
    }
  }
}

function compileParamPattern(pattern: string, field: string): RegExp {
  assertLinearParamPattern(pattern, field);
  if (hasNestedQuantifier(pattern)) bad(`${field} has nested quantifiers`);
  try {
    return new RegExp(pattern, "u");
  } catch {
    bad(`${field} is not a valid regular expression`);
  }
}

function paramPatternMatches(pattern: string, value: string, field: string): boolean {
  const re = compileParamPattern(pattern, field);
  const m = re.exec(value);
  return m !== null && m.index === 0 && m[0] === value;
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

export function readActionCode(raw: unknown): string {
  if (typeof raw !== "string" || !CODE_RE.test(raw)) {
    bad("action code must look like customer.update_phone");
  }
  return raw;
}

function readParamField(raw: unknown, i: number): ParamField {
  if (!isObject(raw)) bad(`params[${i}] must be an object`);
  const name = raw.name;
  if (typeof name !== "string" || !NAME_RE.test(name)) bad(`params[${i}].name is invalid`);
  const type = raw.type === "integer" ? "integer" : raw.type === "string" ? "string" : bad(`params[${i}].type must be string or integer`);
  const field: ParamField = {
    name,
    label: text(raw.label, `params[${i}].label`, 40),
    type,
    required: raw.required !== false,
  };
  if (raw.pattern !== undefined) {
    if (typeof raw.pattern !== "string" || raw.pattern.length > 200) bad(`params[${i}].pattern is invalid`);
    compileParamPattern(raw.pattern, `params[${i}].pattern`);
    field.pattern = raw.pattern;
  }
  if (raw.maxLength !== undefined) {
    if (!Number.isInteger(raw.maxLength) || (raw.maxLength as number) < 1 || (raw.maxLength as number) > 2000) {
      bad(`params[${i}].maxLength must be 1-2000`);
    }
    field.maxLength = raw.maxLength as number;
  }
  return field;
}

function placeholders(s: string): string[] {
  return [...s.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
}

function readPath(raw: unknown, field: string, names: Set<string>): string {
  if (
    typeof raw !== "string" ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.length > 300 ||
    /[?#\s\\]/.test(raw) ||
    raw.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    bad(`${field}.path must be an absolute path without query, fragment or dot segments`);
  }
  for (const p of placeholders(raw)) if (!names.has(p)) bad(`${field}.path names unknown param ${p}`);
  return raw;
}

function readStringMap(raw: unknown, field: string, check: (v: string) => void): Record<string, string> {
  if (!isObject(raw)) bad(`${field} must be an object`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!NAME_RE.test(k)) bad(`${field}.${k} is not a valid key`);
    if (typeof v !== "string" || v.length > 300) bad(`${field}.${k} must be a string`);
    check(v);
    out[k] = v;
  }
  return out;
}

function readTemplate(raw: unknown, kind: "readRequest" | "writeRequest", names: Set<string>): RequestTemplate {
  if (!isObject(raw)) bad(`${kind} must be an object`);
  const path = readPath(raw.path, kind, names);
  if (kind === "readRequest") {
    if (raw.method !== "GET") bad("readRequest.method must be GET");
    if (raw.body !== undefined) bad("readRequest cannot have a body");
    const fields = readStringMap(raw.fields, "readRequest.fields", (v) => {
      if (!/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(v)) bad("readRequest.fields values are dot paths");
    });
    if (!Object.keys(fields).length) bad("readRequest.fields cannot be empty");
    return { method: "GET", path, fields };
  }
  if (raw.method !== "POST" && raw.method !== "PUT" && raw.method !== "PATCH") {
    bad("writeRequest.method must be POST, PUT or PATCH");
  }
  const body =
    raw.body === undefined
      ? {}
      : readStringMap(raw.body, "writeRequest.body", (v) => {
          for (const p of placeholders(v)) if (!names.has(p)) bad(`writeRequest.body names unknown param ${p}`);
        });
  return { method: raw.method, path, body };
}

export function readActionWrite(raw: unknown): ActionWrite {
  if (!isObject(raw)) bad("body must be an object");
  if (typeof raw.connectionId !== "string" || !UUID_RE.test(raw.connectionId)) bad("connectionId must be a uuid");
  if (!Array.isArray(raw.params) || raw.params.length > MAX_PARAMS) bad(`params must be an array of at most ${MAX_PARAMS}`);
  const params = raw.params.map(readParamField);
  const names = new Set(params.map((p) => p.name));
  if (names.size !== params.length) bad("param names must be unique");
  return {
    name: text(raw.name, "name", 80),
    connectionId: raw.connectionId,
    params,
    readRequest: readTemplate(raw.readRequest, "readRequest", names),
    writeRequest: readTemplate(raw.writeRequest, "writeRequest", names),
    status: readStatus(raw.status),
  };
}

export function readConnectionWrite(raw: unknown, opts: { requireSecret: boolean }): ConnectionWrite {
  if (!isObject(raw)) bad("body must be an object");
  let url: URL;
  try {
    url = new URL(String(raw.baseUrl ?? ""));
  } catch {
    bad("baseUrl must be an https URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    bad("baseUrl must be an https URL without credentials, query or fragment");
  }
  const authHeader = typeof raw.authHeader === "string" ? raw.authHeader : "Authorization";
  if (!HEADER_RE.test(authHeader) || FORBIDDEN_HEADERS.has(authHeader.toLowerCase())) {
    bad("authHeader is not an allowed header name");
  }
  let secret: string | null = null;
  if (raw.secret !== undefined) {
    if (typeof raw.secret !== "string" || !raw.secret || raw.secret.length > 4096) bad("secret must be 1-4096 characters");
    secret = raw.secret;
  } else if (opts.requireSecret) {
    bad("secret is required");
  }
  return {
    name: text(raw.name, "name", 80),
    baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, ""),
    authHeader,
    secret,
    status: readStatus(raw.status),
  };
}

export function readParams(schema: ParamField[], raw: unknown): Record<string, string | number> {
  if (!isObject(raw)) bad("params must be an object");
  const known = new Set(schema.map((f) => f.name));
  for (const key of Object.keys(raw)) if (!known.has(key)) bad(`params.${key} is not declared`);
  const out: Record<string, string | number> = {};
  for (const f of schema) {
    const v = raw[f.name];
    if (v === undefined || v === null || v === "") {
      if (f.required) bad(`params.${f.name} is required`);
      continue;
    }
    if (f.type === "integer") {
      if (!Number.isSafeInteger(v)) bad(`params.${f.name} must be an integer`);
      out[f.name] = v as number;
      continue;
    }
    if (typeof v !== "string" || v.length > (f.maxLength ?? 200)) bad(`params.${f.name} must be a short string`);
    if (f.pattern && !paramPatternMatches(f.pattern, v, `params.${f.name}`)) {
      bad(`params.${f.name} has an invalid format`);
    }
    out[f.name] = v;
  }
  return out;
}

function substitute(s: string, params: Record<string, string | number>, encode: boolean): string {
  return s.replace(PLACEHOLDER_RE, (_, name: string) => {
    const v = params[name];
    const str = v === undefined ? "" : String(v);
    return encode ? encodeURIComponent(str) : str;
  });
}

export function renderPath(template: string, params: Record<string, string | number>): string {
  return substitute(template, params, true);
}

export function renderBody(
  body: Record<string, string>,
  params: Record<string, string | number>,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(body)) {
    const whole = v.match(/^\{([A-Za-z][A-Za-z0-9_]{0,63})\}$/);
    out[k] = whole && params[whole[1]] !== undefined ? params[whole[1]] : substitute(v, params, false);
  }
  return out;
}

export function pickFields(fields: Record<string, string>, json: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, path] of Object.entries(fields)) {
    let v: unknown = json;
    for (const part of path.split(".")) v = isObject(v) && Object.hasOwn(v, part) ? v[part] : undefined;
    out[key] = v === undefined ? null : v;
  }
  return out;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
