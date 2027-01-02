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
const UI_TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9/_-]{0,95}$/;
const SKILL_SLUG_UNSAFE = /[/\\]|[\u0000-\u001f\u007f]/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i;

export const PARTNER_INSTALL_POLICIES = ["opt_in", "org_required"] as const;
export type PartnerInstallPolicy = (typeof PARTNER_INSTALL_POLICIES)[number];

const MAX_SKILLS = 50;
const MAX_CONNECTORS = 10;
const MAX_UI_TEMPLATES = 30;
const MAX_UI_TEMPLATE_ELEMENTS = 100;
const MAX_UI_TEMPLATE_BYTES = 64 * 1024;
export const MAX_KNOWLEDGE_MOUNTS = 10;
export const MAX_KNOWLEDGE_SEEDS = 10;
export const MAX_KNOWLEDGE_BLOB_BYTES = 20 * 1024 * 1024;
export const MAX_KNOWLEDGE_FILES = 500;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_RUNTIME_ENV_KEYS = 20;
const MAX_RUNTIME_ENV_VALUE_LEN = 512;
const MAX_BOOTSTRAP_ITEMS = 5;
const MAX_BOOTSTRAP_GRANT_BYTES = 4096;

/**
 * Built-in declarative Dynamic UI component types (`packages/app/src/lib/dynamic-ui/catalog.ts`).
 * Partner UI templates may ONLY reference these whitelisted json-render components —
 * arbitrary React/JS bundles, raw HTML, or `<iframe>` elements are forbidden.
 */
export const ALLOWED_DYNAMIC_UI_COMPONENT_TYPES = new Set([
  "Card",
  "Stack",
  "KpiGrid",
  "Tabs",
  "TabPanel",
  "Divider",
  "Metric",
  "MetricCard",
  "KeyValueGrid",
  "DataTable",
  "Chart",
  "Callout",
  "Text",
  "Badge",
  "Form",
  "FormField",
  "Input",
  "Textarea",
  "Select",
  "Button",
  "ActionBar",
  "AppEntryCard",
]);

export interface PartnerPackUiTemplateInput {
  slug: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  specTemplate: Record<string, unknown>;
  boundSkillOrApi: string | null;
}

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

export interface PartnerKnowledgeMountInput {
  mountKey: string;
  title: string;
  contentHash: string;
  size: number;
  fileCount: number;
}

export interface PartnerKnowledgeSeedInput {
  seedKey: string;
  title: string;
  targetPrefix: string;
  contentHash: string;
  size: number;
}

export interface PartnerPackWrite {
  displayName: string;
  summary: string;
  installPolicy: PartnerInstallPolicy;
  autoEnable: boolean;
  changelog: string;
  skills: PartnerPackSkillInput[];
  connectors: PartnerPackConnectorInput[];
  uiTemplates: PartnerPackUiTemplateInput[];
  knowledgeMounts: PartnerKnowledgeMountInput[];
  knowledgeSeeds: PartnerKnowledgeSeedInput[];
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

function assertSafeTemplateJson(value: unknown, pathLabel: string, depth = 0): void {
  if (depth > 20) fail(`${pathLabel} exceeds maximum nesting depth`);
  if (typeof value === "string") {
    if (DANGEROUS_URI_RE.test(value)) {
      fail(`${pathLabel} contains a disallowed URI scheme`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertSafeTemplateJson(value[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        fail(`${pathLabel} contains forbidden property key: ${k}`);
      }
      assertSafeTemplateJson(v, `${pathLabel}.${k}`, depth + 1);
    }
  }
}

export function readPartnerPackUiTemplate(
  raw: unknown,
  provider?: string,
): PartnerPackUiTemplateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("each uiTemplate must be an object");
  }
  const row = raw as Record<string, unknown>;
  const slug = String(row.slug ?? "").trim();
  if (!UI_TEMPLATE_SLUG_RE.test(slug) || slug.includes("..")) {
    fail(`uiTemplate slug is invalid: ${slug || "(empty)"}`);
  }
  if (provider) {
    const prefix = `${provider}/`;
    if (!slug.startsWith(prefix) || slug.length <= prefix.length) {
      fail(`uiTemplate slug must be namespaced under ${prefix}: ${slug}`);
    }
  }
  const name = String(row.name ?? "").trim();
  if (!name || name.length > 80) {
    fail(`uiTemplate ${slug} name must be 1-80 characters`);
  }
  const description = row.description == null ? "" : String(row.description).trim();
  if (description.length > 400) {
    fail(`uiTemplate ${slug} description must be at most 400 characters`);
  }

  let inputSchema: Record<string, unknown> = {};
  if (row.inputSchema !== undefined && row.inputSchema !== null) {
    if (typeof row.inputSchema !== "object" || Array.isArray(row.inputSchema)) {
      fail(`uiTemplate ${slug} inputSchema must be an object`);
    }
    inputSchema = row.inputSchema as Record<string, unknown>;
    assertSafeTemplateJson(inputSchema, `uiTemplate(${slug}).inputSchema`);
  }

  const specRaw = row.specTemplate;
  if (!specRaw || typeof specRaw !== "object" || Array.isArray(specRaw)) {
    fail(`uiTemplate ${slug} specTemplate must be a json-render Spec object`);
  }
  const spec = specRaw as Record<string, unknown>;
  const root = typeof spec.root === "string" ? spec.root.trim() : "";
  if (!root) {
    fail(`uiTemplate ${slug} specTemplate.root must be a non-empty string`);
  }
  if (!spec.elements || typeof spec.elements !== "object" || Array.isArray(spec.elements)) {
    fail(`uiTemplate ${slug} specTemplate.elements must be an object`);
  }
  const elements = spec.elements as Record<string, unknown>;
  const entries = Object.entries(elements);
  if (entries.length === 0) {
    fail(`uiTemplate ${slug} specTemplate.elements must not be empty`);
  }
  if (entries.length > MAX_UI_TEMPLATE_ELEMENTS) {
    fail(`uiTemplate ${slug} exceeds max ${MAX_UI_TEMPLATE_ELEMENTS} elements`);
  }
  if (!Object.prototype.hasOwnProperty.call(elements, root)) {
    fail(`uiTemplate ${slug} specTemplate.elements is missing root element ${root}`);
  }
  for (const [elKey, elVal] of entries) {
    if (!elVal || typeof elVal !== "object" || Array.isArray(elVal)) {
      fail(`uiTemplate ${slug} element ${elKey} must be an object`);
    }
    const elType = String((elVal as Record<string, unknown>).type ?? "").trim();
    if (!ALLOWED_DYNAMIC_UI_COMPONENT_TYPES.has(elType)) {
      fail(
        `uiTemplate ${slug} element ${elKey} uses disallowed component type: ${elType || "(empty)"}`,
      );
    }
  }
  assertSafeTemplateJson(spec, `uiTemplate(${slug}).specTemplate`);

  const serializedBytes = Buffer.byteLength(JSON.stringify(spec), "utf8");
  if (serializedBytes > MAX_UI_TEMPLATE_BYTES) {
    fail(`uiTemplate ${slug} specTemplate exceeds max size (${MAX_UI_TEMPLATE_BYTES} bytes)`);
  }

  let boundSkillOrApi: string | null = null;
  if (row.boundSkillOrApi !== undefined && row.boundSkillOrApi !== null && String(row.boundSkillOrApi).trim() !== "") {
    boundSkillOrApi = String(row.boundSkillOrApi).trim();
    if (boundSkillOrApi.length > 128 || CONTROL_CHAR_RE.test(boundSkillOrApi)) {
      fail(`uiTemplate ${slug} boundSkillOrApi is invalid`);
    }
  }

  return {
    slug,
    name,
    description,
    inputSchema,
    specTemplate: spec,
    boundSkillOrApi,
  };
}

export function partnerKnowledgeMountPath(provider: string, mountKey: string): string {
  return `knowledge/_partner/${provider.trim().toLowerCase()}/${mountKey.trim()}`;
}

export function readPartnerKnowledgeMount(raw: unknown): PartnerKnowledgeMountInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("each knowledgeMount must be an object");
  }
  const row = raw as Record<string, unknown>;
  const mountKey = String(row.mountKey ?? "").trim();
  if (!SLUG_RE.test(mountKey)) {
    fail(`knowledgeMount mountKey must be lowercase letters, digits and hyphens: ${mountKey || "(empty)"}`);
  }
  const title = String(row.title ?? "").trim();
  if (!title || title.length > 80 || CONTROL_CHAR_RE.test(title)) {
    fail(`knowledgeMount ${mountKey} title must be 1-80 characters without control characters`);
  }
  const contentHash = String(row.contentHash ?? "").trim().toLowerCase();
  if (!SHA256_RE.test(contentHash)) {
    fail(`knowledgeMount ${mountKey} contentHash must be a sha256 hex digest`);
  }
  const size = Number(row.size ?? NaN);
  if (!Number.isInteger(size) || size < 1 || size > MAX_KNOWLEDGE_BLOB_BYTES) {
    fail(`knowledgeMount ${mountKey} size must be 1..${MAX_KNOWLEDGE_BLOB_BYTES} bytes`);
  }
  const fileCount = row.fileCount === undefined || row.fileCount === null ? 0 : Number(row.fileCount);
  if (!Number.isInteger(fileCount) || fileCount < 0 || fileCount > MAX_KNOWLEDGE_FILES) {
    fail(`knowledgeMount ${mountKey} fileCount must be 0..${MAX_KNOWLEDGE_FILES}`);
  }
  return { mountKey, title, contentHash, size, fileCount };
}

export function readPartnerKnowledgeSeed(raw: unknown): PartnerKnowledgeSeedInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("each knowledgeSeed must be an object");
  }
  const row = raw as Record<string, unknown>;
  const seedKey = String(row.seedKey ?? "").trim();
  if (!SLUG_RE.test(seedKey)) {
    fail(`knowledgeSeed seedKey must be lowercase letters, digits and hyphens: ${seedKey || "(empty)"}`);
  }
  const title = String(row.title ?? "").trim();
  if (!title || title.length > 80 || CONTROL_CHAR_RE.test(title)) {
    fail(`knowledgeSeed ${seedKey} title must be 1-80 characters without control characters`);
  }
  const targetPrefix = String(row.targetPrefix ?? "").trim().replace(/\/+$/, "");
  if (
    !targetPrefix.startsWith("knowledge/") ||
    targetPrefix.length <= "knowledge/".length ||
    targetPrefix.length > 200 ||
    targetPrefix.includes("\\") ||
    CONTROL_CHAR_RE.test(targetPrefix)
  ) {
    fail(`knowledgeSeed ${seedKey} targetPrefix must be a relative path under knowledge/`);
  }
  if (targetPrefix === "knowledge/_partner" || targetPrefix.startsWith("knowledge/_partner/")) {
    fail(`knowledgeSeed ${seedKey} targetPrefix may not target reserved knowledge/_partner/`);
  }
  const segments = targetPrefix.split("/").slice(1);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      fail(`knowledgeSeed ${seedKey} targetPrefix contains invalid segment: ${seg || "(empty)"}`);
    }
  }
  const contentHash = String(row.contentHash ?? "").trim().toLowerCase();
  if (!SHA256_RE.test(contentHash)) {
    fail(`knowledgeSeed ${seedKey} contentHash must be a sha256 hex digest`);
  }
  const size = Number(row.size ?? NaN);
  if (!Number.isInteger(size) || size < 1 || size > MAX_KNOWLEDGE_BLOB_BYTES) {
    fail(`knowledgeSeed ${seedKey} size must be 1..${MAX_KNOWLEDGE_BLOB_BYTES} bytes`);
  }
  return { seedKey, title, targetPrefix, contentHash, size };
}

export function readPartnerPackWrite(
  body: Record<string, unknown>,
  opts: { allowedNpmScopes: readonly string[]; provider?: string },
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

  const rawUiTemplates = body.uiTemplates ?? [];
  if (!Array.isArray(rawUiTemplates)) fail("uiTemplates must be an array");
  if (rawUiTemplates.length > MAX_UI_TEMPLATES) {
    fail(`a pack can declare at most ${MAX_UI_TEMPLATES} uiTemplates`);
  }
  const uiTemplates = rawUiTemplates.map((t) => readPartnerPackUiTemplate(t, opts.provider));
  const seenUiTemplates = new Set<string>();
  for (const t of uiTemplates) {
    if (seenUiTemplates.has(t.slug)) fail(`uiTemplate ${t.slug} is listed twice`);
    seenUiTemplates.add(t.slug);
  }

  const rawMounts = body.knowledgeMounts ?? [];
  if (!Array.isArray(rawMounts)) fail("knowledgeMounts must be an array");
  if (rawMounts.length > MAX_KNOWLEDGE_MOUNTS) {
    fail(`a pack can declare at most ${MAX_KNOWLEDGE_MOUNTS} knowledgeMounts`);
  }
  const knowledgeMounts = rawMounts.map(readPartnerKnowledgeMount);
  const seenMounts = new Set<string>();
  for (const m of knowledgeMounts) {
    if (seenMounts.has(m.mountKey)) fail(`knowledgeMount ${m.mountKey} is listed twice`);
    seenMounts.add(m.mountKey);
  }

  const rawSeeds = body.knowledgeSeeds ?? [];
  if (!Array.isArray(rawSeeds)) fail("knowledgeSeeds must be an array");
  if (rawSeeds.length > MAX_KNOWLEDGE_SEEDS) {
    fail(`a pack can declare at most ${MAX_KNOWLEDGE_SEEDS} knowledgeSeeds`);
  }
  const knowledgeSeeds = rawSeeds.map(readPartnerKnowledgeSeed);
  const seenSeeds = new Set<string>();
  for (const s of knowledgeSeeds) {
    if (seenSeeds.has(s.seedKey)) fail(`knowledgeSeed ${s.seedKey} is listed twice`);
    seenSeeds.add(s.seedKey);
  }

  if (
    skills.length === 0 &&
    connectors.length === 0 &&
    uiTemplates.length === 0 &&
    knowledgeMounts.length === 0 &&
    knowledgeSeeds.length === 0
  ) {
    fail("a partner capability pack needs at least one skill, connector, uiTemplate, or knowledge bundle");
  }

  return {
    displayName,
    summary,
    installPolicy,
    autoEnable,
    changelog,
    skills,
    connectors,
    uiTemplates,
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
