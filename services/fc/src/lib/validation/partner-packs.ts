/**
 * Validation rules for Partner Capability Packs and Handoff Connector Bootstrap.
 *
 * Design: docs/specs/2027-01-01-partner-capability-packs-design.md
 */
import { ApiError } from "../http-utils.js";
import {
  assertArgv,
  readCapabilityPackConnector,
  type CapabilityPackConnectorInput,
} from "./capability-pack.js";

const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_SLUG_UNSAFE = /[/\\]|[\u0000-\u001f\u007f]/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const PARTNER_INSTALL_POLICIES = ["opt_in", "org_required"] as const;
export type PartnerInstallPolicy = (typeof PARTNER_INSTALL_POLICIES)[number];

const MAX_SKILLS = 50;
const MAX_CONNECTORS = 10;
const MAX_RUNTIME_ENV_KEYS = 20;
const MAX_RUNTIME_ENV_VALUE_LEN = 512;
const MAX_BOOTSTRAP_ITEMS = 5;
const MAX_BOOTSTRAP_GRANT_BYTES = 4096;

/**
 * Environment variables that a partner connector's static `runtimeEnv` must
 * NEVER override when spawned on a member's or shared host's `amuxd`.
 */
export const FORBIDDEN_CONNECTOR_RUNTIME_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "HOME",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "TEAMCLU_RUNTIME_CONTEXT_TOKEN",
  "TEAMCLU_RUNTIME_CONTEXT_SOCK",
  "TEAMCLU_RUNTIME_CONTEXT_URL",
  "AMUXD_HOME",
]);

export interface PartnerPackSkillInput {
  slug: string;
  pinnedVersion: number | null;
}

export interface PartnerPackConnectorInput extends CapabilityPackConnectorInput {
  bootstrapLoginArgs: string[];
  runtimeEnv: Record<string, string>;
}

export interface PartnerPackWrite {
  displayName: string;
  summary: string;
  installPolicy: PartnerInstallPolicy;
  autoEnable: boolean;
  changelog: string;
  skills: PartnerPackSkillInput[];
  connectors: PartnerPackConnectorInput[];
  knowledgeMounts: Record<string, unknown>[];
  knowledgeSeeds: Record<string, unknown>[];
}

export interface ConnectorBootstrapItem {
  connectorKey: string;
  grant: string;
}

function fail(message: string): never {
  throw new ApiError(400, "validation_failed", message);
}

export function assertPartnerProvider(raw: string): string {
  const provider = String(raw ?? "").trim().toLowerCase();
  if (!PROVIDER_RE.test(provider)) {
    fail(`invalid partner provider: ${raw || "(empty)"}`);
  }
  return provider;
}

export function assertPartnerPackSlug(raw: string): string {
  const slug = String(raw ?? "").trim();
  if (!SLUG_RE.test(slug)) {
    fail("pack slug must be lowercase letters, digits and hyphens");
  }
  return slug;
}

/**
 * Checks that `npmPackage` is permitted by the partner's `allowed_npm_scopes`.
 * Each allowlist entry may be:
 *   - an exact package name (e.g. `"@betly/cli"` or `"betly-cli"`), or
 *   - a scope prefix ending in `/` (e.g. `"@betly/"`).
 * Fail closed when the allowlist is empty.
 */
export function assertAllowedNpmPackage(
  npmPackage: string,
  allowedNpmScopes: readonly string[],
): void {
  if (!allowedNpmScopes.length) {
    fail(`partner has no allowed npm packages configured; cannot register ${npmPackage}`);
  }
  const ok = allowedNpmScopes.some((rule) => {
    const entry = rule.trim();
    if (!entry) return false;
    if (entry.endsWith("/")) return npmPackage.startsWith(entry);
    return npmPackage === entry;
  });
  if (!ok) {
    fail(`npm package ${npmPackage} is outside this partner's allowed_npm_scopes`);
  }
}

export function readRuntimeEnv(raw: unknown, connectorKey: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    fail(`connector ${connectorKey} runtimeEnv must be an object`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_RUNTIME_ENV_KEYS) {
    fail(`connector ${connectorKey} runtimeEnv has too many entries (max ${MAX_RUNTIME_ENV_KEYS})`);
  }
  const out: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (!ENV_KEY_RE.test(key)) {
      fail(`connector ${connectorKey} runtimeEnv key is invalid: ${key}`);
    }
    if (
      FORBIDDEN_CONNECTOR_RUNTIME_ENV_KEYS.has(key) ||
      key.startsWith("DYLD_") ||
      key.startsWith("LD_") ||
      key.startsWith("TEAMCLU_")
    ) {
      fail(`connector ${connectorKey} runtimeEnv may not override ${key}`);
    }
    if (typeof val !== "string" || val.length > MAX_RUNTIME_ENV_VALUE_LEN || CONTROL_CHAR_RE.test(val)) {
      fail(`connector ${connectorKey} runtimeEnv[${key}] must be a short string without control characters`);
    }
    out[key] = val;
  }
  return out;
}

export function readPartnerPackSkill(raw: unknown): PartnerPackSkillInput {
  if (typeof raw === "string") {
    const slug = raw.trim();
    if (!slug || slug.length > 64 || SKILL_SLUG_UNSAFE.test(slug)) {
      fail(`skill slug is invalid: ${slug || "(empty)"}`);
    }
    return { slug, pinnedVersion: null };
  }
  const row = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
  if (!row) fail("each skill must be a string or object");
  const slug = String(row.slug ?? "").trim();
  if (!slug || slug.length > 64 || SKILL_SLUG_UNSAFE.test(slug)) {
    fail(`skill slug is invalid: ${slug || "(empty)"}`);
  }
  let pinnedVersion: number | null = null;
  if (row.pinnedVersion !== undefined && row.pinnedVersion !== null) {
    const v = Number(row.pinnedVersion);
    if (!Number.isInteger(v) || v < 1) {
      fail(`skill ${slug} pinnedVersion must be a positive integer or null`);
    }
    pinnedVersion = v;
  }
  return { slug, pinnedVersion };
}

export function readPartnerPackConnector(
  raw: unknown,
  allowedNpmScopes: readonly string[],
): PartnerPackConnectorInput {
  const base = readCapabilityPackConnector(raw);
  assertAllowedNpmPackage(base.npmPackage, allowedNpmScopes);
  const row = raw as Record<string, unknown>;
  const bootstrapLoginArgs = assertArgv(
    "bootstrapLoginArgs",
    row.bootstrapLoginArgs ?? [],
    { allowEmpty: true },
  );
  const runtimeEnv = readRuntimeEnv(row.runtimeEnv, base.key);
  return {
    ...base,
    bootstrapLoginArgs,
    runtimeEnv,
  };
}

function readJsonObjectArray(label: string, raw: unknown): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(`${label} must be an array`);
  if (raw.length > 20) fail(`${label} has too many entries`);
  return raw.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      fail(`${label}[${i}] must be an object`);
    }
    return item as Record<string, unknown>;
  });
}

export function readPartnerPackWrite(
  body: Record<string, unknown>,
  opts: { allowedNpmScopes: readonly string[] },
): PartnerPackWrite {
  const displayName = String(body.displayName ?? "").trim();
  if (!displayName || displayName.length > 80) {
    fail("displayName must be 1-80 characters");
  }
  const summary = body.summary == null ? "" : String(body.summary);
  if (summary.length > 400) fail("summary must be at most 400 characters");

  const rawPolicy = body.installPolicy ?? "org_required";
  if (
    typeof rawPolicy !== "string" ||
    !PARTNER_INSTALL_POLICIES.includes(rawPolicy as PartnerInstallPolicy)
  ) {
    fail(`installPolicy must be one of ${PARTNER_INSTALL_POLICIES.join(", ")}`);
  }
  const installPolicy = rawPolicy as PartnerInstallPolicy;
  const autoEnable = body.autoEnable === undefined ? true : Boolean(body.autoEnable);
  const changelog = body.changelog == null ? "" : String(body.changelog).trim();

  const rawSkills = body.skills ?? [];
  if (!Array.isArray(rawSkills)) fail("skills must be an array");
  if (rawSkills.length > MAX_SKILLS) fail(`a pack can reference at most ${MAX_SKILLS} skills`);
  const skills = rawSkills.map(readPartnerPackSkill);
  const seenSkills = new Set<string>();
  for (const s of skills) {
    if (seenSkills.has(s.slug)) fail(`skill ${s.slug} is listed twice`);
    seenSkills.add(s.slug);
  }

  const rawConnectors = body.connectors ?? [];
  if (!Array.isArray(rawConnectors)) fail("connectors must be an array");
  if (rawConnectors.length > MAX_CONNECTORS) {
    fail(`a pack can declare at most ${MAX_CONNECTORS} connectors`);
  }
  const connectors = rawConnectors.map((c) => readPartnerPackConnector(c, opts.allowedNpmScopes));
  const seenConnectors = new Set<string>();
  for (const c of connectors) {
    if (seenConnectors.has(c.key)) fail(`connector ${c.key} is listed twice`);
    seenConnectors.add(c.key);
  }

  if (skills.length === 0 && connectors.length === 0) {
    fail("a partner capability pack needs at least one skill or connector");
  }

  const knowledgeMounts = readJsonObjectArray("knowledgeMounts", body.knowledgeMounts);
  const knowledgeSeeds = readJsonObjectArray("knowledgeSeeds", body.knowledgeSeeds);

  return {
    displayName,
    summary,
    installPolicy,
    autoEnable,
    changelog,
    skills,
    connectors,
    knowledgeMounts,
    knowledgeSeeds,
  };
}

export function readConnectorBootstrap(raw: unknown): ConnectorBootstrapItem[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) fail("connectorBootstrap must be an array");
  if (raw.length === 0) return undefined;
  if (raw.length > MAX_BOOTSTRAP_ITEMS) {
    fail(`connectorBootstrap may contain at most ${MAX_BOOTSTRAP_ITEMS} items`);
  }
  const out: ConnectorBootstrapItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      fail(`connectorBootstrap[${i}] must be an object`);
    }
    const rec = item as Record<string, unknown>;
    const connectorKey = String(rec.connectorKey ?? "").trim();
    if (!SLUG_RE.test(connectorKey)) {
      fail(`connectorBootstrap[${i}].connectorKey is invalid`);
    }
    if (seen.has(connectorKey)) {
      fail(`connectorBootstrap contains duplicate connectorKey: ${connectorKey}`);
    }
    seen.add(connectorKey);
    const grant = typeof rec.grant === "string" ? rec.grant : "";
    if (!grant || Buffer.byteLength(grant, "utf8") > MAX_BOOTSTRAP_GRANT_BYTES || CONTROL_CHAR_RE.test(grant)) {
      fail(`connectorBootstrap[${i}].grant must be a non-empty string up to ${MAX_BOOTSTRAP_GRANT_BYTES} bytes without control characters`);
    }
    out.push({ connectorKey, grant });
  }
  return out;
}
