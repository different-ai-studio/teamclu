/**
 * Zero-dependency `pack.yaml` / `pack.json` parser, schema validator, and
 * npm exact-version verifier for `teamclu partner pack publish`.
 *
 * Design: docs/specs/2027-01-01-partner-capability-packs-design.md (§4.6.1)
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const UI_TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9/_-]{0,95}$/;
const NPM_PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;
const BIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i;

export const ALLOWED_UI_COMPONENT_TYPES = new Set([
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

const ALLOWED_REGISTRIES = new Set([
  "https://registry.npmjs.org",
  "https://registry.npmmirror.com",
]);
const ALLOWED_LOGIN_MODES = new Set(["none", "qrcode", "browser", "device_code", "token"]);
const ALLOWED_INSTALL_POLICIES = new Set(["opt_in", "org_required"]);

const FORBIDDEN_RUNTIME_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_PATH",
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
  "AMUXD_HOME",
]);

function stripInlineComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalar(raw) {
  const s = stripInlineComment(raw).trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    // Split on commas outside quotes
    const items = [];
    let cur = "";
    let quote = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        cur += ch;
        if (ch === "\\" && quote === '"') {
          if (i + 1 < inner.length) cur += inner[++i];
        } else if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ",") {
        items.push(parseScalar(cur));
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(parseScalar(cur));
    return items;
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }
  return s;
}

/**
 * Minimal indentation-driven YAML parser covering `pack.yaml`:
 * nested mappings, lists of scalars, and lists of mappings (with nested maps).
 */
export function parsePackYaml(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }

  const lines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripInlineComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim() });
  }

  let idx = 0;

  function parseBlock(minIndent) {
    if (idx >= lines.length || lines[idx].indent < minIndent) return {};
    if (lines[idx].text.startsWith("- ") || lines[idx].text === "-") {
      return parseList(lines[idx].indent);
    }
    return parseMap(lines[idx].indent);
  }

  function parseList(listIndent) {
    const arr = [];
    while (idx < lines.length && lines[idx].indent === listIndent) {
      const t = lines[idx].text;
      if (!t.startsWith("- ") && t !== "-") break;
      const rest = t === "-" ? "" : t.slice(2).trim();
      idx++;
      if (!rest) {
        arr.push(idx < lines.length && lines[idx].indent > listIndent ? parseBlock(lines[idx].indent) : null);
        continue;
      }
      const kv = rest.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (kv) {
        const obj = {};
        const key = kv[1];
        const val = kv[2].trim();
        if (val) {
          obj[key] = parseScalar(val);
        } else if (idx < lines.length && lines[idx].indent > listIndent + 2) {
          obj[key] = parseBlock(lines[idx].indent);
        } else {
          obj[key] = null;
        }
        // Consume sibling keys indented under this list item
        if (idx < lines.length && lines[idx].indent > listIndent) {
          const itemIndent = lines[idx].indent;
          const extra = parseMap(itemIndent);
          Object.assign(obj, extra);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (idx < lines.length && lines[idx].indent === mapIndent) {
      const t = lines[idx].text;
      if (t.startsWith("- ")) break;
      const kv = t.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!kv) {
        throw new Error(`Invalid YAML line: ${t}`);
      }
      const key = kv[1];
      const val = kv[2].trim();
      idx++;
      if (val) {
        obj[key] = parseScalar(val);
      } else if (idx < lines.length && lines[idx].indent > mapIndent) {
        obj[key] = parseBlock(lines[idx].indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  return parseBlock(0);
}

export function loadPackManifestFile(filePath, opts = {}) {
  const absPath = resolve(filePath);
  const raw = readFileSync(absPath, "utf8");
  const parsed = parsePackYaml(raw);
  return validatePackManifest(parsed, { ...opts, baseDir: dirname(absPath) });
}

function assertSafeJsonTree(value, label, depth = 0) {
  if (depth > 20) throw new Error(`${label} exceeds max nesting depth`);
  if (typeof value === "string") {
    if (DANGEROUS_URI_RE.test(value)) {
      throw new Error(`${label} contains disallowed URI scheme`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertSafeJsonTree(value[i], `${label}[${i}]`, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        throw new Error(`${label} contains forbidden property key: ${k}`);
      }
      assertSafeJsonTree(v, `${label}.${k}`, depth + 1);
    }
  }
}

function normalizeUiTemplateEntry(entry, { baseDir, provider }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("each uiTemplate entry must be an object");
  }
  let merged = { ...entry };
  if (entry.sourceFile) {
    if (!baseDir) {
      throw new Error(`uiTemplate sourceFile requires a manifest baseDir: ${entry.sourceFile}`);
    }
    const tplPath = resolve(baseDir, String(entry.sourceFile));
    const loaded = parsePackYaml(readFileSync(tplPath, "utf8"));
    if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
      throw new Error(`uiTemplate file must parse to an object: ${entry.sourceFile}`);
    }
    merged = { ...loaded, ...entry };
  }
  const slug = String(merged.slug ?? "").trim();
  if (!UI_TEMPLATE_SLUG_RE.test(slug) || slug.includes("..")) {
    throw new Error(`invalid uiTemplate slug: ${slug || "(empty)"}`);
  }
  if (provider) {
    const prefix = `${String(provider).trim().toLowerCase()}/`;
    if (!slug.startsWith(prefix) || slug.length <= prefix.length) {
      throw new Error(`uiTemplate slug must be namespaced under ${prefix}: ${slug}`);
    }
  }
  const name = String(merged.name ?? "").trim();
  if (!name || name.length > 80) {
    throw new Error(`uiTemplate ${slug} name must be 1-80 characters`);
  }
  const description = merged.description == null ? "" : String(merged.description).trim();
  if (description.length > 400) {
    throw new Error(`uiTemplate ${slug} description must be at most 400 characters`);
  }
  const inputSchema =
    merged.inputSchema && typeof merged.inputSchema === "object" && !Array.isArray(merged.inputSchema)
      ? merged.inputSchema
      : {};
  const specTemplate = merged.specTemplate;
  if (!specTemplate || typeof specTemplate !== "object" || Array.isArray(specTemplate)) {
    throw new Error(`uiTemplate ${slug} specTemplate must be a json-render Spec object`);
  }
  const root = typeof specTemplate.root === "string" ? specTemplate.root.trim() : "";
  if (!root) {
    throw new Error(`uiTemplate ${slug} specTemplate.root must be a non-empty string`);
  }
  const elements = specTemplate.elements;
  if (!elements || typeof elements !== "object" || Array.isArray(elements)) {
    throw new Error(`uiTemplate ${slug} specTemplate.elements must be an object`);
  }
  const entries = Object.entries(elements);
  if (entries.length === 0 || !Object.prototype.hasOwnProperty.call(elements, root)) {
    throw new Error(`uiTemplate ${slug} specTemplate.elements must contain root ${root}`);
  }
  for (const [elKey, elVal] of entries) {
    const elType = String(elVal?.type ?? "").trim();
    if (!ALLOWED_UI_COMPONENT_TYPES.has(elType)) {
      throw new Error(`uiTemplate ${slug} element ${elKey} uses disallowed component type: ${elType}`);
    }
  }
  assertSafeJsonTree(inputSchema, `uiTemplate(${slug}).inputSchema`);
  assertSafeJsonTree(specTemplate, `uiTemplate(${slug}).specTemplate`);

  const boundSkillOrApi =
    merged.boundSkillOrApi != null && String(merged.boundSkillOrApi).trim() !== ""
      ? String(merged.boundSkillOrApi).trim()
      : null;

  return {
    slug,
    name,
    description,
    inputSchema,
    specTemplate,
    boundSkillOrApi,
  };
}

function normalizeKnowledgeMountEntry(entry, { baseDir }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("each knowledgeMount entry must be an object");
  }
  const mountKey = String(entry.mountKey ?? "").trim();
  if (!SLUG_RE.test(mountKey)) {
    throw new Error(`invalid knowledgeMount mountKey: ${mountKey || "(empty)"}`);
  }
  const title = String(entry.title ?? mountKey).trim();
  if (!title || title.length > 80 || CONTROL_CHAR_RE.test(title)) {
    throw new Error(`knowledgeMount ${mountKey} title must be 1-80 characters`);
  }
  const sourceDir = entry.sourceDir
    ? baseDir
      ? resolve(baseDir, String(entry.sourceDir))
      : String(entry.sourceDir)
    : null;
  const contentHash = entry.contentHash ? String(entry.contentHash).trim().toLowerCase() : null;
  const size = entry.size != null ? Number(entry.size) : null;
  const fileCount = entry.fileCount != null ? Number(entry.fileCount) : 0;
  if (!sourceDir && (!contentHash || !SHA256_RE.test(contentHash) || !Number.isInteger(size) || size < 1)) {
    throw new Error(`knowledgeMount ${mountKey} requires sourceDir or contentHash + size`);
  }
  return { mountKey, title, sourceDir, contentHash, size, fileCount };
}

function normalizeKnowledgeSeedEntry(entry, { baseDir }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("each knowledgeSeed entry must be an object");
  }
  const seedKey = String(entry.seedKey ?? "").trim();
  if (!SLUG_RE.test(seedKey)) {
    throw new Error(`invalid knowledgeSeed seedKey: ${seedKey || "(empty)"}`);
  }
  const title = String(entry.title ?? seedKey).trim();
  if (!title || title.length > 80 || CONTROL_CHAR_RE.test(title)) {
    throw new Error(`knowledgeSeed ${seedKey} title must be 1-80 characters`);
  }
  const targetPrefix = String(entry.targetPrefix ?? "").trim().replace(/\/+$/, "");
  if (
    !targetPrefix.startsWith("knowledge/") ||
    targetPrefix.length <= "knowledge/".length ||
    targetPrefix === "knowledge/_partner" ||
    targetPrefix.startsWith("knowledge/_partner/") ||
    targetPrefix.includes("\\") ||
    CONTROL_CHAR_RE.test(targetPrefix)
  ) {
    throw new Error(
      `knowledgeSeed ${seedKey} targetPrefix must be under knowledge/ and not knowledge/_partner/`,
    );
  }
  for (const seg of targetPrefix.split("/").slice(1)) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`knowledgeSeed ${seedKey} targetPrefix contains invalid segment: ${seg}`);
    }
  }
  const sourceDir = entry.sourceDir
    ? baseDir
      ? resolve(baseDir, String(entry.sourceDir))
      : String(entry.sourceDir)
    : null;
  const contentHash = entry.contentHash ? String(entry.contentHash).trim().toLowerCase() : null;
  const size = entry.size != null ? Number(entry.size) : null;
  if (!sourceDir && (!contentHash || !SHA256_RE.test(contentHash) || !Number.isInteger(size) || size < 1)) {
    throw new Error(`knowledgeSeed ${seedKey} requires sourceDir or contentHash + size`);
  }
  return { seedKey, title, targetPrefix, sourceDir, contentHash, size };
}

export function validatePackManifest(raw, opts = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("pack manifest must be a YAML/JSON object");
  }
  const slug = String(raw.slug ?? "").trim();
  if (!SLUG_RE.test(slug)) {
    throw new Error(`pack slug must match ${SLUG_RE}: ${slug || "(empty)"}`);
  }
  const displayName = String(raw.displayName ?? "").trim();
  if (!displayName || displayName.length > 80) {
    throw new Error("displayName must be 1-80 characters");
  }
  const summary = raw.summary == null ? "" : String(raw.summary);
  if (summary.length > 400) {
    throw new Error("summary must be at most 400 characters");
  }
  const installPolicy = String(raw.installPolicy ?? "org_required");
  if (!ALLOWED_INSTALL_POLICIES.has(installPolicy)) {
    throw new Error(`installPolicy must be opt_in or org_required: ${installPolicy}`);
  }
  const autoEnable = raw.autoEnable === undefined ? true : Boolean(raw.autoEnable);

  const rawSkills = raw.skills ?? [];
  if (!Array.isArray(rawSkills)) throw new Error("skills must be an array");
  const seenSkills = new Set();
  const skills = rawSkills.map((item) => {
    const entry = typeof item === "string" ? { slug: item, pinnedVersion: null } : item;
    if (!entry || typeof entry !== "object") throw new Error("each skill must be a string or object");
    const s = String(entry.slug ?? "").trim();
    if (!s || !SLUG_RE.test(s)) throw new Error(`invalid skill slug: ${s || "(empty)"}`);
    if (seenSkills.has(s)) throw new Error(`duplicate skill in pack: ${s}`);
    seenSkills.add(s);
    let pinnedVersion = null;
    if (entry.pinnedVersion !== undefined && entry.pinnedVersion !== null) {
      const v = Number(entry.pinnedVersion);
      if (!Number.isInteger(v) || v < 1) {
        throw new Error(`skill ${s} pinnedVersion must be a positive integer or null`);
      }
      pinnedVersion = v;
    }
    return { slug: s, pinnedVersion };
  });

  const rawConnectors = raw.connectors ?? [];
  if (!Array.isArray(rawConnectors)) throw new Error("connectors must be an array");
  const seenConnectors = new Set();
  const connectors = rawConnectors.map((c) => {
    if (!c || typeof c !== "object") throw new Error("each connector must be an object");
    const key = String(c.key ?? "").trim();
    if (!SLUG_RE.test(key)) throw new Error(`invalid connector key: ${key || "(empty)"}`);
    if (seenConnectors.has(key)) throw new Error(`duplicate connector key: ${key}`);
    seenConnectors.add(key);

    const npmPackage = String(c.npmPackage ?? "").trim();
    if (!NPM_PACKAGE_RE.test(npmPackage)) {
      throw new Error(`connector ${key} npmPackage is invalid: ${npmPackage}`);
    }
    const lockedVersion = String(c.lockedVersion ?? "").trim();
    if (!SEMVER_RE.test(lockedVersion)) {
      throw new Error(`connector ${key} lockedVersion must be an exact semver: ${lockedVersion}`);
    }
    const minVersion = String(c.minVersion ?? lockedVersion).trim();
    if (!SEMVER_RE.test(minVersion)) {
      throw new Error(`connector ${key} minVersion must be an exact semver: ${minVersion}`);
    }
    const detectBin = String(c.detectBin ?? "").trim();
    if (!BIN_RE.test(detectBin)) {
      throw new Error(`connector ${key} detectBin must be a command name: ${detectBin}`);
    }
    const detectArgs = Array.isArray(c.detectArgs) ? c.detectArgs.map(String) : ["--version"];
    const loginCheckArgs = Array.isArray(c.loginCheckArgs) ? c.loginCheckArgs.map(String) : [];
    const loginArgs = Array.isArray(c.loginArgs) ? c.loginArgs.map(String) : [];
    const bootstrapLoginArgs = Array.isArray(c.bootstrapLoginArgs)
      ? c.bootstrapLoginArgs.map(String)
      : [];

    const loginMode = String(c.loginMode ?? (loginArgs.length ? "browser" : "none"));
    if (!ALLOWED_LOGIN_MODES.has(loginMode)) {
      throw new Error(`connector ${key} loginMode is invalid: ${loginMode}`);
    }

    let registryUrl = null;
    if (c.registryUrl != null && c.registryUrl !== "") {
      registryUrl = String(c.registryUrl);
      if (!ALLOWED_REGISTRIES.has(registryUrl)) {
        throw new Error(`connector ${key} registryUrl must be npmjs.org or npmmirror.com`);
      }
    }

    const runtimeEnv = {};
    if (c.runtimeEnv != null) {
      if (typeof c.runtimeEnv !== "object" || Array.isArray(c.runtimeEnv)) {
        throw new Error(`connector ${key} runtimeEnv must be an object`);
      }
      for (const [k, v] of Object.entries(c.runtimeEnv)) {
        if (!ENV_KEY_RE.test(k)) {
          throw new Error(`connector ${key} runtimeEnv key is invalid: ${k}`);
        }
        if (
          FORBIDDEN_RUNTIME_ENV_KEYS.has(k) ||
          k.startsWith("DYLD_") ||
          k.startsWith("LD_") ||
          k.startsWith("TEAMCLU_")
        ) {
          throw new Error(`connector ${key} runtimeEnv may not override ${k}`);
        }
        const strVal = String(v);
        if (strVal.length > 512 || CONTROL_CHAR_RE.test(strVal)) {
          throw new Error(`connector ${key} runtimeEnv[${k}] value is invalid`);
        }
        runtimeEnv[k] = strVal;
      }
    }

    return {
      key,
      npmPackage,
      lockedVersion,
      minVersion,
      detectBin,
      detectArgs,
      loginCheckArgs,
      loginArgs,
      bootstrapLoginArgs,
      runtimeEnv,
      loginMode,
      source: "npm",
      registryUrl,
    };
  });

  const rawUiTemplates = raw.uiTemplates ?? [];
  if (!Array.isArray(rawUiTemplates)) throw new Error("uiTemplates must be an array");
  const seenUiTemplates = new Set();
  const uiTemplates = rawUiTemplates.map((entry) => {
    const tpl = normalizeUiTemplateEntry(entry, opts);
    if (seenUiTemplates.has(tpl.slug)) {
      throw new Error(`duplicate uiTemplate slug in pack: ${tpl.slug}`);
    }
    seenUiTemplates.add(tpl.slug);
    return tpl;
  });

  const rawMounts = raw.knowledgeMounts ?? [];
  if (!Array.isArray(rawMounts)) throw new Error("knowledgeMounts must be an array");
  const seenMounts = new Set();
  const knowledgeMounts = rawMounts.map((entry) => {
    const m = normalizeKnowledgeMountEntry(entry, opts);
    if (seenMounts.has(m.mountKey)) throw new Error(`duplicate knowledgeMount: ${m.mountKey}`);
    seenMounts.add(m.mountKey);
    return m;
  });

  const rawSeeds = raw.knowledgeSeeds ?? [];
  if (!Array.isArray(rawSeeds)) throw new Error("knowledgeSeeds must be an array");
  const seenSeeds = new Set();
  const knowledgeSeeds = rawSeeds.map((entry) => {
    const s = normalizeKnowledgeSeedEntry(entry, opts);
    if (seenSeeds.has(s.seedKey)) throw new Error(`duplicate knowledgeSeed: ${s.seedKey}`);
    seenSeeds.add(s.seedKey);
    return s;
  });

  if (
    skills.length === 0 &&
    connectors.length === 0 &&
    uiTemplates.length === 0 &&
    knowledgeMounts.length === 0 &&
    knowledgeSeeds.length === 0
  ) {
    throw new Error("pack manifest needs at least one skill, connector, uiTemplate, or knowledge bundle");
  }

  return {
    slug,
    displayName,
    summary,
    installPolicy,
    autoEnable,
    skills,
    connectors,
    uiTemplates,
    knowledgeMounts,
    knowledgeSeeds,
  };
}

/**
 * Verifies that `npmPackage@version` actually exists on the target npm registry
 * before publishing a partner pack referencing it.
 */
export async function verifyNpmPackageVersion(
  npmPackage,
  version,
  registryUrl = null,
  fetchImpl = fetch,
) {
  const registry = (registryUrl || "https://registry.npmjs.org").replace(/\/$/, "");
  const encodedPkg = encodeURIComponent(npmPackage);
  const url = `${registry}/${encodedPkg}/${encodeURIComponent(version)}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
  });
  if (!res.ok) {
    throw new Error(
      `npm check failed: ${npmPackage}@${version} not found at ${registry} (HTTP ${res.status})`,
    );
  }
}
