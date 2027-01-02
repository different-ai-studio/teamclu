/**
 * Skill approvals — config and param validation.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §5, §6.2
 *
 * Params only ever reach the business system through renderPath/renderBody,
 * which encode them; a template can name declared params and nothing else.
 */

import { ApiError } from "../http-utils.js";
import { readApiMatch, type ApiMatch } from "./api-call.js";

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
  /** Null when the caller did not say, so an older client leaves it alone. */
  directCalls: boolean | null;
};

export type RuleWrite = {
  name: string;
  connectionId: string;
  match: ApiMatch;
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

const DEFAULT_MAX_LENGTH = 200;

type CharPred = (cp: number) => boolean;
type Piece = { pred: CharPred; min: number; max: number };

function isLineTerminator(cp: number): boolean {
  return cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029;
}

function isDigit(cp: number): boolean {
  return cp >= 48 && cp <= 57;
}

function isWord(cp: number): boolean {
  return isDigit(cp) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95;
}

function isSpace(cp: number): boolean {
  return (
    cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d || cp === 0x20 ||
    cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000 || cp === 0xfeff
  );
}

function readHexValue(pattern: string, i: number, n: number): { value: number; next: number } | null {
  if (i + n > pattern.length) return null;
  let value = 0;
  for (let k = 0; k < n; k++) {
    const c = pattern.charCodeAt(i + k);
    const hex =
      c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (hex < 0) return null;
    value = (value << 4) + hex;
  }
  return { value, next: i + n };
}

function parseEscape(
  pattern: string,
  i: number,
  field: string,
  inClass: boolean,
): { pred: CharPred; cp: number | null; next: number } {
  if (pattern[i] !== "\\" || i + 1 >= pattern.length) bad(`${field} is not an allowed param pattern`);
  const n = pattern[i + 1];
  if (n >= "0" && n <= "9") bad(`${field} is not an allowed param pattern`);
  if (n === "k") bad(`${field} is not an allowed param pattern`);
  if ((n === "p" || n === "P") && pattern[i + 2] === "{") bad(`${field} is not an allowed param pattern`);
  if (n === "x") {
    const hex = readHexValue(pattern, i + 2, 2);
    if (!hex) bad(`${field} is not an allowed param pattern`);
    return { pred: (cp) => cp === hex.value, cp: hex.value, next: hex.next };
  }
  if (n === "u") {
    if (pattern[i + 2] === "{") {
      let j = i + 3;
      let digits = 0;
      let value = 0;
      while (j < pattern.length && /[0-9A-Fa-f]/.test(pattern[j])) {
        const c = pattern.charCodeAt(j);
        const hex = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c - 87;
        value = value * 16 + hex;
        if (value > 0x10ffff) bad(`${field} is not an allowed param pattern`);
        digits += 1;
        j += 1;
      }
      if (!digits || pattern[j] !== "}") bad(`${field} is not an allowed param pattern`);
      return { pred: (cp) => cp === value, cp: value, next: j + 1 };
    }
    const hex = readHexValue(pattern, i + 2, 4);
    if (!hex) bad(`${field} is not an allowed param pattern`);
    return { pred: (cp) => cp === hex.value, cp: hex.value, next: hex.next };
  }
  if (n === "c") {
    if (i + 2 >= pattern.length || !/[A-Za-z]/.test(pattern[i + 2])) bad(`${field} is not an allowed param pattern`);
    const value = pattern.charCodeAt(i + 2) % 32;
    return { pred: (cp) => cp === value, cp: value, next: i + 3 };
  }
  const simple: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11, "0": 0 };
  if (n in simple) {
    const value = simple[n];
    return { pred: (cp) => cp === value, cp: value, next: i + 2 };
  }
  if (n === "d") return { pred: isDigit, cp: null, next: i + 2 };
  if (n === "D") return { pred: (cp) => !isDigit(cp), cp: null, next: i + 2 };
  if (n === "w") return { pred: isWord, cp: null, next: i + 2 };
  if (n === "W") return { pred: (cp) => !isWord(cp), cp: null, next: i + 2 };
  if (n === "s") return { pred: isSpace, cp: null, next: i + 2 };
  if (n === "S") return { pred: (cp) => !isSpace(cp), cp: null, next: i + 2 };
  if (!inClass && (n === "b" || n === "B")) bad(`${field} is not an allowed param pattern`);
  const value = n.codePointAt(0) ?? 0;
  return { pred: (cp) => cp === value, cp: value, next: i + 2 };
}

function parseCharClass(pattern: string, i: number, field: string): { pred: CharPred; next: number } {
  if (pattern[i] !== "[") bad(`${field} is not an allowed param pattern`);
  i += 1;
  let negate = false;
  if (pattern[i] === "^") {
    negate = true;
    i += 1;
  }
  const ranges: Array<[number, number]> = [];
  const extras: CharPred[] = [];
  let saw = false;
  const readClassAtom = (): { cp: number | null; pred: CharPred; next: number } => {
    if (pattern[i] === "\\") {
      const esc = parseEscape(pattern, i, field, true);
      return { cp: esc.cp, pred: esc.pred, next: esc.next };
    }
    if (i >= pattern.length || pattern[i] === "]") bad(`${field} is not an allowed param pattern`);
    const cp = pattern.codePointAt(i) ?? 0;
    const next = i + (cp > 0xffff ? 2 : 1);
    return { cp, pred: (c) => c === cp, next };
  };
  if (pattern[i] === "]") {
    ranges.push([0x5d, 0x5d]);
    i += 1;
    saw = true;
  }
  while (i < pattern.length && pattern[i] !== "]") {
    const start = readClassAtom();
    i = start.next;
    saw = true;
    if (pattern[i] === "-" && pattern[i + 1] && pattern[i + 1] !== "]") {
      if (start.cp === null) bad(`${field} is not an allowed param pattern`);
      i += 1;
      const end = readClassAtom();
      if (end.cp === null || end.cp < start.cp) bad(`${field} is not an allowed param pattern`);
      ranges.push([start.cp, end.cp]);
      i = end.next;
    } else if (start.cp === null) {
      extras.push(start.pred);
    } else {
      ranges.push([start.cp, start.cp]);
    }
  }
  if (pattern[i] !== "]" || !saw) bad(`${field} is not an allowed param pattern`);
  const pred: CharPred = (cp) => {
    let hit = extras.some((fn) => fn(cp));
    if (!hit) hit = ranges.some(([a, b]) => cp >= a && cp <= b);
    return negate ? !hit : hit;
  };
  return { pred, next: i + 1 };
}

function parseQuantifier(
  pattern: string,
  i: number,
  field: string,
  maxRepeat: number,
): { min: number; max: number; next: number } {
  const c = pattern[i];
  if (c === "?" || c === "*" || c === "+") {
    if (pattern[i + 1] === "?") bad(`${field} is not an allowed param pattern`);
    if (c === "?") return { min: 0, max: 1, next: i + 1 };
    if (c === "*") return { min: 0, max: Number.POSITIVE_INFINITY, next: i + 1 };
    return { min: 1, max: Number.POSITIVE_INFINITY, next: i + 1 };
  }
  if (c !== "{") return { min: 1, max: 1, next: i };
  const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
  if (!m) bad(`${field} is not an allowed param pattern`);
  const min = Number(m[1]);
  const max = m[2] === undefined ? min : m[3] === "" ? Number.POSITIVE_INFINITY : Number(m[3]);
  if (!Number.isSafeInteger(min) || (Number.isFinite(max) && (!Number.isSafeInteger(max) || max < min))) {
    bad(`${field} is not an allowed param pattern`);
  }
  if (min > maxRepeat || (Number.isFinite(max) && max > maxRepeat)) {
    bad(`${field} is not an allowed param pattern`);
  }
  const next = i + m[0].length;
  if (pattern[next] === "?") bad(`${field} is not an allowed param pattern`);
  return { min, max, next };
}

/** Restricted pattern language: literals, escapes, `.`, classes, and `? * + {n} {n,m}`. */
function parseParamPattern(pattern: string, field: string, maxRepeat: number): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  let lastWasAtom = false;
  const pushAtom = (pred: CharPred) => {
    const q = parseQuantifier(pattern, i, field, maxRepeat);
    pieces.push({ pred, min: q.min, max: q.max });
    i = q.next;
    lastWasAtom = false;
  };
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "(" || c === ")" || c === "|" || c === "^" || c === "$") {
      bad(`${field} is not an allowed param pattern`);
    }
    if (c === "\\") {
      const esc = parseEscape(pattern, i, field, false);
      i = esc.next;
      pushAtom(esc.pred);
    } else if (c === "[") {
      const cls = parseCharClass(pattern, i, field);
      i = cls.next;
      pushAtom(cls.pred);
    } else if (c === ".") {
      i += 1;
      pushAtom((cp) => !isLineTerminator(cp));
    } else if (c === "?" || c === "*" || c === "+" || c === "{") {
      if (!lastWasAtom) bad(`${field} is not an allowed param pattern`);
      const last = pieces[pieces.length - 1];
      const q = parseQuantifier(pattern, i, field, maxRepeat);
      last.min = q.min;
      last.max = q.max;
      i = q.next;
      lastWasAtom = false;
    } else if (c === "}" || c === "]") {
      bad(`${field} is not an allowed param pattern`);
    } else {
      const cp = pattern.codePointAt(i) ?? 0;
      i += cp > 0xffff ? 2 : 1;
      pushAtom((ch) => ch === cp);
    }
    lastWasAtom = pieces.length > 0 && (pieces[pieces.length - 1].min !== 1 || pieces[pieces.length - 1].max !== 1)
      ? false
      : true;
  }
  return pieces;
}

function valueCodePoints(value: string): number[] {
  const out: number[] = [];
  for (const ch of value) out.push(ch.codePointAt(0) ?? 0);
  return out;
}

/** DP match whose cost is pattern pieces times value length. */
function piecesMatch(pieces: Piece[], value: string): boolean {
  const cps = valueCodePoints(value);
  const n = cps.length;
  let cur = new Uint8Array(n + 1);
  cur[0] = 1;
  for (const piece of pieces) {
    const run = new Int32Array(n + 1);
    for (let i = n - 1; i >= 0; i--) run[i] = piece.pred(cps[i]) ? run[i + 1] + 1 : 0;
    const diff = new Int32Array(n + 2);
    for (let start = 0; start <= n; start++) {
      if (!cur[start]) continue;
      const avail = run[start];
      if (avail < piece.min) continue;
      const maxTake = Number.isFinite(piece.max) ? Math.min(avail, piece.max) : avail;
      diff[start + piece.min] += 1;
      diff[start + maxTake + 1] -= 1;
    }
    const next = new Uint8Array(n + 1);
    let cover = 0;
    for (let j = 0; j <= n; j++) {
      cover += diff[j];
      if (cover > 0) next[j] = 1;
    }
    cur = next;
  }
  return cur[n] === 1;
}

function compileParamPattern(pattern: string, field: string, maxRepeat: number): Piece[] {
  return parseParamPattern(pattern, field, maxRepeat);
}

function paramPatternMatches(pattern: string, value: string, field: string, maxRepeat: number): boolean {
  return piecesMatch(compileParamPattern(pattern, field, maxRepeat), value);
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
  if (raw.maxLength !== undefined) {
    if (!Number.isInteger(raw.maxLength) || (raw.maxLength as number) < 1 || (raw.maxLength as number) > 2000) {
      bad(`params[${i}].maxLength must be 1-2000`);
    }
    field.maxLength = raw.maxLength as number;
  }
  if (raw.pattern !== undefined) {
    if (typeof raw.pattern !== "string" || raw.pattern.length > 200) bad(`params[${i}].pattern is invalid`);
    compileParamPattern(raw.pattern, `params[${i}].pattern`, field.maxLength ?? DEFAULT_MAX_LENGTH);
    field.pattern = raw.pattern;
  }
  return field;
}

function placeholders(s: string): string[] {
  return [...s.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
}

function readPath(raw: unknown, field: string, names: Set<string>, required: Set<string>): string {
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
  for (const p of placeholders(raw)) {
    if (!names.has(p)) bad(`${field}.path names unknown param ${p}`);
    if (!required.has(p)) bad(`${field}.path placeholder ${p} must name a required param`);
  }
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

function readTemplate(
  raw: unknown,
  kind: "readRequest" | "writeRequest",
  names: Set<string>,
  required: Set<string>,
): RequestTemplate {
  if (!isObject(raw)) bad(`${kind} must be an object`);
  const path = readPath(raw.path, kind, names, required);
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
  const required = new Set(params.filter((p) => p.required).map((p) => p.name));
  return {
    name: text(raw.name, "name", 80),
    connectionId: raw.connectionId,
    params,
    readRequest: readTemplate(raw.readRequest, "readRequest", names, required),
    writeRequest: readTemplate(raw.writeRequest, "writeRequest", names, required),
    status: readStatus(raw.status),
  };
}

export function readRuleWrite(raw: Record<string, unknown>): RuleWrite {
  if (typeof raw.connectionId !== "string" || !UUID_RE.test(raw.connectionId)) bad("connectionId must be a uuid");
  return {
    name: text(raw.name, "name", 80),
    connectionId: raw.connectionId,
    match: readApiMatch(raw.match),
    status: readStatus(raw.status),
  };
}

export type ReadTest = {
  connectionId: string | null;
  connection: ConnectionWrite | null;
  readRequest: RequestTemplate;
  params: Record<string, string | number>;
};

/** A dry run of one read: a saved connection, or one that is not saved yet. */
export function readReadTest(raw: unknown): ReadTest {
  if (!isObject(raw)) bad("body must be an object");
  if ((raw.connectionId === undefined) === (raw.connection === undefined)) {
    bad("exactly one of connectionId and connection is required");
  }
  if (raw.connectionId !== undefined && (typeof raw.connectionId !== "string" || !UUID_RE.test(raw.connectionId))) {
    bad("connectionId must be a uuid");
  }
  if (!Array.isArray(raw.params) || raw.params.length > MAX_PARAMS) bad(`params must be an array of at most ${MAX_PARAMS}`);
  const schema = raw.params.map(readParamField);
  const names = new Set(schema.map((p) => p.name));
  if (names.size !== schema.length) bad("param names must be unique");
  const required = new Set(schema.filter((p) => p.required).map((p) => p.name));
  const readRequest = readTemplate(raw.readRequest, "readRequest", names, required);
  // The new values are not known yet, so only the params the read uses count.
  const used = new Set(placeholders(readRequest.path));
  return {
    connectionId: raw.connectionId === undefined ? null : (raw.connectionId as string),
    connection: raw.connection === undefined ? null : readConnectionWrite(raw.connection, { requireSecret: true }),
    readRequest,
    params: readParams(schema.filter((p) => used.has(p.name)), raw.values),
  };
}

function readBaseUrl(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    bad("baseUrl must be an https URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    bad("baseUrl must be an https URL without credentials, query or fragment");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

export type ConnectionMode = "forward" | "token";

/** Null when the body does not say: a new connection forwards, an existing one keeps its mode. */
export function readConnectionMode(raw: unknown): ConnectionMode | null {
  const mode = isObject(raw) ? raw.mode : undefined;
  if (mode === undefined || mode === null) return null;
  if (mode !== "forward" && mode !== "token") bad("mode must be forward or token");
  return mode;
}

export type TokenConnectionWrite = { name: string; baseUrl: string; status: "active" | "inactive" };

/**
 * A token connection holds no credential and is never called by the cloud.
 * A body that brings one was written for the other mode; refusing it beats
 * leaving the admin to think a credential was stored.
 */
export function readTokenConnectionWrite(raw: unknown): TokenConnectionWrite {
  if (!isObject(raw)) bad("body must be an object");
  if (raw.secret !== undefined) bad("a token connection stores no secret");
  if (raw.directCalls === true) bad("a token connection has no direct calls; the business system decides each request");
  return { name: text(raw.name, "name", 80), baseUrl: readBaseUrl(raw.baseUrl), status: readStatus(raw.status) };
}

export function readConnectionWrite(raw: unknown, opts: { requireSecret: boolean }): ConnectionWrite {
  if (!isObject(raw)) bad("body must be an object");
  const baseUrl = readBaseUrl(raw.baseUrl);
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
  if (raw.directCalls !== undefined && typeof raw.directCalls !== "boolean") bad("directCalls must be a boolean");
  return {
    name: text(raw.name, "name", 80),
    baseUrl,
    authHeader,
    secret,
    status: readStatus(raw.status),
    directCalls: raw.directCalls === undefined ? null : (raw.directCalls as boolean),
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
    if (v === "." || v === "..") bad(`params.${f.name} must not be a dot segment`);
    if (f.pattern && !paramPatternMatches(f.pattern, v, `params.${f.name}`, f.maxLength ?? DEFAULT_MAX_LENGTH)) {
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

export function renderedRequestUrl(
  baseUrl: string,
  pathTemplate: string,
  params: Record<string, string | number>,
): string {
  const rendered = renderPath(pathTemplate, params);
  if (rendered.split("/").some((seg) => seg === "." || seg === "..")) {
    bad("rendered path must not contain a dot segment");
  }
  const href = baseUrl + rendered;
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(href);
    base = new URL(baseUrl);
  } catch {
    bad("rendered path is not a valid URL");
  }
  const expectedPath = `${base.pathname.replace(/\/$/, "")}${rendered}`;
  if (parsed.origin !== base.origin || parsed.pathname !== expectedPath || parsed.search || parsed.hash) {
    bad("rendered path was rewritten");
  }
  return href;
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

const MAX_FIELD_DEPTH = 4;

function pathsEndingIn(json: unknown, leaf: string, prefix: string[] = []): string[] {
  if (!isObject(json) || prefix.length >= MAX_FIELD_DEPTH) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(json)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) continue;
    const path = [...prefix, key];
    if (key === leaf) out.push(path.join("."));
    out.push(...pathsEndingIn(value, leaf, path));
  }
  return out;
}

function hasPath(json: unknown, path: string): boolean {
  let v: unknown = json;
  for (const part of path.split(".")) {
    if (!isObject(v) || !Object.hasOwn(v, part)) return false;
    v = v[part];
  }
  return true;
}

/**
 * Where each field really is in the answer. Business systems often wrap the
 * record (`{ data: { phone } }`); a field that is absent at its path but has
 * exactly one match by name is found there. Anything ambiguous is missing.
 */
export function locateFields(
  fields: Record<string, string>,
  json: unknown,
): { fields: Record<string, string>; missing: string[] } {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const [key, path] of Object.entries(fields)) {
    if (hasPath(json, path)) {
      out[key] = path;
      continue;
    }
    const found = pathsEndingIn(json, path.split(".").pop() ?? path);
    out[key] = found.length === 1 ? found[0] : path;
    if (found.length !== 1) missing.push(key);
  }
  return { fields: out, missing };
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
