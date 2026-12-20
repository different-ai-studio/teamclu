/**
 * Capability-pack manifest checks.
 *
 * The database constraints repeat the shapes that can be expressed as CHECKs.
 * Argv contents cannot: a connector command is spawned by the member's daemon
 * with no shell, and the only thing standing between a catalog row and that
 * argv is this module. Routes and the repository both call it.
 */

import { ApiError } from "../http-utils.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NPM_PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;
const BIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SKILL_SLUG_UNSAFE = /[/\\]|[\u0000-\u001f\u007f]/;

export const CAPABILITY_PACK_REGISTRIES = [
  "https://registry.npmjs.org",
  "https://registry.npmmirror.com",
] as const;

const MAX_SKILLS = 50;
const MAX_CONNECTORS = 10;
const MAX_ARGS = 16;
const MAX_ARG_LEN = 200;

export const CAPABILITY_PACK_LOGIN_MODES = ["none", "qrcode", "browser", "device_code", "token"] as const;
export type CapabilityPackLoginMode = (typeof CAPABILITY_PACK_LOGIN_MODES)[number];

const QR_FLAG = "--output-qrcode";

export interface CapabilityPackSkillInput {
  slug: string;
  version: number;
}

export interface CapabilityPackConnectorInput {
  key: string;
  npmPackage: string;
  lockedVersion: string;
  detectBin: string;
  detectArgs: string[];
  minVersion: string;
  loginCheckArgs: string[];
  loginArgs: string[];
  loginMode: CapabilityPackLoginMode;
  source: "npm";
  registryUrl: string | null;
}

export interface CapabilityPackWrite {
  slug?: string;
  displayName?: string;
  summary?: string;
  skills?: CapabilityPackSkillInput[];
  connectors?: CapabilityPackConnectorInput[];
}

function fail(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

export function assertArgv(label: string, value: unknown, opts: { allowEmpty: boolean }): string[] {
  if (!Array.isArray(value)) fail(`${label} must be an array of strings`);
  if (!opts.allowEmpty && value.length === 0) fail(`${label} must not be empty`);
  if (value.length > MAX_ARGS) fail(`${label} has too many arguments`);
  return value.map((item, index) => {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_ARG_LEN) {
      fail(`${label}[${index}] must be a short non-empty string`);
    }
    if (/[\u0000-\u001f\u007f]/.test(item)) fail(`${label}[${index}] contains a control character`);
    return item;
  });
}

export function readCapabilityPackSkill(raw: unknown): CapabilityPackSkillInput {
  const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!row) fail("each skill must be an object");
  const slug = String(row.slug ?? "").trim();
  if (!slug || slug.length > 64 || SKILL_SLUG_UNSAFE.test(slug)) {
    fail(`skill slug is not a registry id: ${slug || "(empty)"}`);
  }
  const version = row.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    fail(`skill ${slug} version must be a positive integer`);
  }
  return { slug, version };
}

export function readCapabilityPackConnector(raw: unknown): CapabilityPackConnectorInput {
  const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!row) fail("each connector must be an object");
  const key = String(row.key ?? "").trim();
  if (!SLUG_RE.test(key)) fail("connector key must be lowercase letters, digits and hyphens");
  const npmPackage = String(row.npmPackage ?? "").trim();
  if (!NPM_PACKAGE_RE.test(npmPackage)) fail(`npm package is not an exact name: ${npmPackage}`);
  const lockedVersion = String(row.lockedVersion ?? "").trim();
  if (!SEMVER_RE.test(lockedVersion)) {
    fail(`connector ${key} version must be an exact semver, not a range`);
  }
  const minVersion = String(row.minVersion ?? "").trim();
  if (!SEMVER_RE.test(minVersion)) fail(`connector ${key} minVersion must be an exact semver`);
  const detectBin = String(row.detectBin ?? "").trim();
  if (!BIN_RE.test(detectBin)) fail(`connector ${key} detectBin must be a command name, not a path`);
  const detectArgs = assertArgv("detectArgs", row.detectArgs ?? ["--version"], { allowEmpty: false });
  const loginCheckArgs = assertArgv("loginCheckArgs", row.loginCheckArgs ?? [], { allowEmpty: true });
  const loginArgs = assertArgv("loginArgs", row.loginArgs ?? [], { allowEmpty: true });
  const loginMode = readLoginMode(key, row.loginMode, loginCheckArgs, loginArgs);
  if (row.source !== undefined && row.source !== "npm") {
    fail("phase 1 connectors are npm packages only");
  }
  let registryUrl: string | null = null;
  if (row.registryUrl != null && row.registryUrl !== "") {
    registryUrl = String(row.registryUrl);
    if (!CAPABILITY_PACK_REGISTRIES.includes(registryUrl as (typeof CAPABILITY_PACK_REGISTRIES)[number])) {
      fail("registryUrl must be registry.npmjs.org or registry.npmmirror.com");
    }
  }
  return {
    key,
    npmPackage,
    lockedVersion,
    detectBin,
    detectArgs,
    minVersion,
    loginCheckArgs,
    loginArgs,
    loginMode,
    source: "npm",
    registryUrl,
  };
}

/** The mode a connector written before `loginMode` existed is read as. */
export function deriveLoginMode(
  loginCheckArgs: readonly string[],
  loginArgs: readonly string[],
): CapabilityPackLoginMode {
  if (loginArgs.length === 0) return loginCheckArgs.length ? "token" : "none";
  return loginArgs[loginArgs.length - 1] === QR_FLAG ? "qrcode" : "browser";
}

function readLoginMode(
  key: string,
  raw: unknown,
  loginCheckArgs: string[],
  loginArgs: string[],
): CapabilityPackLoginMode {
  if (raw !== undefined && raw !== null && !CAPABILITY_PACK_LOGIN_MODES.includes(raw as CapabilityPackLoginMode)) {
    fail(`connector ${key} loginMode must be one of ${CAPABILITY_PACK_LOGIN_MODES.join(", ")}`);
  }
  const mode = (raw as CapabilityPackLoginMode | null | undefined) ?? deriveLoginMode(loginCheckArgs, loginArgs);
  const endsWithQr = loginArgs[loginArgs.length - 1] === QR_FLAG;
  switch (mode) {
    case "none":
      if (loginArgs.length || loginCheckArgs.length) {
        fail(`connector ${key} has no login, so loginArgs and loginCheckArgs must be empty`);
      }
      break;
    case "token":
      if (loginArgs.length) fail(`connector ${key} signs in with a token, so loginArgs must be empty`);
      break;
    case "qrcode":
      if (!endsWithQr) fail(`connector ${key} qrcode login needs loginArgs ending in ${QR_FLAG}`);
      break;
    case "browser":
    case "device_code":
      if (!loginArgs.length) fail(`connector ${key} ${mode} login needs loginArgs`);
      if (endsWithQr) fail(`connector ${key} loginArgs end in ${QR_FLAG}; use loginMode qrcode`);
      break;
  }
  if (mode !== "none" && mode !== "token" && !loginCheckArgs.length) {
    fail(`connector ${key} ${mode} login needs loginCheckArgs to tell a member they are signed out`);
  }
  return mode;
}

export function readCapabilityPackWrite(
  body: Record<string, unknown>,
  opts: { partial: boolean },
): CapabilityPackWrite {
  const out: CapabilityPackWrite = {};
  if (!opts.partial || body.slug !== undefined) {
    const slug = String(body.slug ?? "").trim();
    if (!SLUG_RE.test(slug)) fail("slug must be lowercase letters, digits and hyphens");
    out.slug = slug;
  }
  if (!opts.partial || body.displayName !== undefined) {
    const displayName = String(body.displayName ?? "").trim();
    if (!displayName || displayName.length > 80) fail("displayName must be 1-80 characters");
    out.displayName = displayName;
  }
  if (!opts.partial || body.summary !== undefined) {
    const summary = body.summary == null ? "" : String(body.summary);
    if (summary.length > 400) fail("summary must be at most 400 characters");
    out.summary = summary;
  }
  if (!opts.partial || body.skills !== undefined) {
    if (!Array.isArray(body.skills)) fail("skills must be an array");
    if (body.skills.length > MAX_SKILLS) fail(`a pack can reference at most ${MAX_SKILLS} skills`);
    const skills = body.skills.map(readCapabilityPackSkill);
    const seen = new Set<string>();
    for (const skill of skills) {
      if (seen.has(skill.slug)) fail(`skill ${skill.slug} is listed twice`);
      seen.add(skill.slug);
    }
    out.skills = skills;
  }
  if (!opts.partial || body.connectors !== undefined) {
    if (!Array.isArray(body.connectors)) fail("connectors must be an array");
    if (body.connectors.length > MAX_CONNECTORS) {
      fail(`a pack can declare at most ${MAX_CONNECTORS} connectors`);
    }
    const connectors = body.connectors.map(readCapabilityPackConnector);
    const seen = new Set<string>();
    for (const connector of connectors) {
      if (seen.has(connector.key)) fail(`connector ${connector.key} is listed twice`);
      seen.add(connector.key);
    }
    out.connectors = connectors;
  }
  if (!opts.partial) {
    const skills = out.skills ?? [];
    const connectors = out.connectors ?? [];
    // These official packs are MCP servers, not npm CLIs. The client installs
    // the official URLs or local command through the team MCP catalog.
    const mcpOnly = new Set(["ops-mcp", "jianying", "notion", "linear", "canva"]);
    if (skills.length === 0 && connectors.length === 0 && !mcpOnly.has(out.slug ?? "")) {
      fail("a pack needs at least one skill or one connector");
    }
  }
  return out;
}
