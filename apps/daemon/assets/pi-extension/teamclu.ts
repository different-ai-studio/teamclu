/**
 * TeamClu pi extension — workspace MCP bridge and session tools.
 *
 * Shipped inside amuxd (include_str!), materialized to
 * `~/.amuxd/pi/extensions/teamclu.ts` at pi spawn and loaded via `-e <path>`.
 * `knowledge-gate.mjs` is materialized beside it; this file imports it, so
 * they must stay in the same directory.
 *
 * ## Env contract (set by amuxd `pi_rpc/process.rs` at spawn)
 *
 * - `TEAMCLU_MCP_SERVERS` — JSON object of every MCP server this workspace
 *   gets (device, team and workspace layers, merged by amuxd), normalized by
 *   `pi_server_spec` (`pi_rpc/mod.rs`) into two shapes:
 *       { "<name>": { "type": "local",  "command": [...], "environment": {…} } }
 *       { "<name>": { "type": "remote", "url": "…",       "headers": {…} } }
 *
 * - `TEAMCLU_MCP_CONFIG_PATH` — `mcp.effective.json`: the same merged map as a
 *   file (`{ "mcp": { … } }`), rewritten by amuxd whenever any layer changes and
 *   watched so a change re-bridges without restarting pi. It is the whole set,
 *   never one layer of it: the workspace's old `opencode.json`, which this used
 *   to watch, held only the workspace layer, so every write to it disposed the
 *   device and team servers (teamclu-introspect among them).
 *
 * - `TEAMCLU_MCP_TOOL_CACHE_DIR` — where each server's `tools/list` result is
 *   cached, so session startup does not wait on a cold connection.
 *
 * - `TEAMCLU_RUNTIME_CONTEXT_SOCK` (unix) — the socket on which amuxd hands
 *   this host, and every process it spawns, the daemon's cloud access token
 *   (`POST /internal/runtime-context/cloud-token`, `Accept: text/plain` for the
 *   bare token). Nothing is presented on it: the daemon identifies the caller
 *   by its process ancestry. See the cloud-token section below.
 *
 * ## MCP
 *
 * pi's own MCP extension is CLI-only (see the MCP client section), so this
 * extension is the MCP client, built on the
 * official `@modelcontextprotocol/sdk`, which `amuxd pi install` installs into
 * this file's directory (`pi_install::mcp_sdk`). Local (stdio) and remote
 * (streamable HTTP, falling back to SSE) servers are both supported.
 * A remote server that answers 401 gets a `<server>_sign_in` tool; browser
 * OAuth on a loopback callback starts only when a tool is used. Tokens stay
 * in `~/.amuxd/mcp-oauth/`.
 *
 * ## Tool calls
 *
 * `tool_call` blocks only the knowledge gate and the team-library rules.
 * Tool execution itself is not held for a person to approve.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
  createKnowledgeGate,
  KNOWLEDGE_OFF_PROMPT,
  messageText,
  withoutKnowledgeMark,
} from "./knowledge-gate.mjs";
import { withShellSession } from "./shell-session.mjs";
import { createMcpOAuth, headersHaveAuthorization, mcpOAuthErrorCode } from "./mcp-oauth.mjs";

// Loose ExtensionAPI typing: the real types live in
// @earendil-works/pi-coding-agent, which is not a dependency of this directory
// (only @modelcontextprotocol/sdk is) — runtime shape is what matters.
/** What pi accepts back from a tool: `AgentToolResult.content` is
 *  `(TextContent | ImageContent)[]`. */
type PiToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
type ToolCallEvent = {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
};
type ExtensionUIDialogOptions = { timeout?: number; signal?: AbortSignal };

type TeamcluExtensionUIContext = {
  sessionId?: string;
  confirm(title: string, message?: string, options?: ExtensionUIDialogOptions): Promise<boolean>;
  select(
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined>;
  setTitle?(title: string): void;
};
type ExtensionContext = {
  ui: TeamcluExtensionUIContext;
  /** Turn abort signal; undefined when the agent is not streaming. */
  signal?: AbortSignal;
  /** Current model; pi sets `.provider` (e.g. `"anthropic"`). */
  model?: unknown;
  modelRegistry?: {
    complete?(
      model: unknown,
      context: { messages: Array<{ role: string; content: string }> },
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
};
/** What pi hands a `tool_result` handler (`ToolResultEventBase` upstream). */
type ToolResultEvent = {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: PiToolContent[];
  details?: unknown;
  structuredContent?: unknown;
  isError: boolean;
};
/** What a `tool_result` handler may return. Omitted fields keep pi's values,
 *  except `details`, which pi takes from the hook result alone — and
 *  `structuredContent`, which is dropped when `content` is replaced without it. */
type ToolResultEventResult = {
  content?: PiToolContent[];
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
};
type ExtensionAPI = {
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => Promise<{ block: boolean; reason?: string } | undefined>,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: ToolResultEvent,
      ctx: ExtensionContext,
    ) => Promise<ToolResultEventResult | undefined>,
  ): void;
  on(
    event: "before_agent_start",
    handler: (
      event: { systemPrompt?: string; prompt?: string },
      ctx: ExtensionContext,
    ) => Promise<{ systemPrompt?: string } | undefined>,
  ): void;
  on(
    event: "before_provider_headers",
    handler: (
      event: { headers: Record<string, string | null> },
      ctx: ExtensionContext,
    ) => void,
  ): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      // pi's real signature continues (onUpdate, ctx); the question tool needs
      // ctx.ui, the MCP proxies ignore both.
      onUpdate?: unknown,
      ctx?: ExtensionContext,
    ): Promise<{ content: PiToolContent[]; isError?: boolean }>;
  }): void;
  registerProvider(id: string, config: Record<string, unknown>): void;
};

// ---------------------------------------------------------------------------
// Anthropic OAuth system prompt (teamclu#1260)
// ---------------------------------------------------------------------------

/** pi's default prompt embeds a self-documentation index under "Pi documentation …".
 *  Anthropic's OAuth subscription discriminator rejects that block as non–Claude Code
 *  usage. TeamClu users never need it; strip for the native anthropic provider only.
 *
 *  pi ≥ 0.99 wraps every prompt section in a tag, so the index is its own
 *  `<docs>…</docs>` block. pi 0.84 had untagged sections; that form is still
 *  matched (stopping before project_context, skills, or cwd) because the legacy
 *  `--mode rpc` fallback runs whatever pi the user has installed. */
const PI_SELF_DOCUMENTATION_BLOCK = /\n\n<docs>\nPi documentation[\s\S]*?\n<\/docs>(?=\n|$)/;
const LEGACY_PI_SELF_DOCUMENTATION_BLOCK =
  /\n\nPi documentation[\s\S]*?(?=\n\n<project_context>|\n\nThe following skills provide|\nCurrent working directory:)/;

function stripPiSelfDocumentation(prompt: string): string {
  return prompt
    .replace(PI_SELF_DOCUMENTATION_BLOCK, "")
    .replace(LEGACY_PI_SELF_DOCUMENTATION_BLOCK, "");
}

function shouldStripPiSelfDocumentation(ctx?: ExtensionContext): boolean {
  const model = ctx?.model;
  return (
    !!model &&
    typeof model === "object" &&
    (model as { provider?: unknown }).provider === "anthropic"
  );
}

// ---------------------------------------------------------------------------
// Session context injection (concurrent session deeplink correctness)
// ---------------------------------------------------------------------------

const SESSION_SCOPED_TOOLS = new Set([
  "get_session_deeplink",
  "manage_participants",
  "archive_session",
  "export_pi_transcript",
  "memory_search",
  "memory_propose",
]);

const KNOWLEDGE_VAULT_PROMPT =
  "Team knowledge is a Markdown vault whose main body is a Wiki compiled from the team's documents. For any question about the team's knowledge, knowledge_read wiki/index.md first (maxChars 12000), then knowledge_read the listed pages or knowledge_search with pathPrefix wiki/. Pages elsewhere in the vault are written by hand: search them when the Wiki does not answer, and when they disagree with the Wiki, the Wiki wins. Search with the subject's own words (年假申请, not a whole question); a result marked partial only matches some of them, so check it fits before using it. When a read says truncated, call it again with offset set to nextOffset before you say something is not there. For a source file in the documents library (资料库), use document_search then document_read; those tools enforce directory ACL, cover the text of PDF and Office files, and fetch cloud-only files. Cite the document path they return. Only treat knowledge_read or document_read content as fact; if nothing matches, say you do not know. Never write under wiki/ — it is rebuilt from documents. Do not read documents/, team-documents/, or team-knowledge/ with file tools.";

const knowledgeGate = createKnowledgeGate();

const TEAM_LIBRARY_FILE_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "glob",
  "find",
  "list",
  "ls",
  "bash",
]);

function collectToolPathStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectToolPathStrings(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectToolPathStrings(item, out);
    }
  }
}

function touchesTeamLibrary(text: string): boolean {
  const normalized = text.replace(/\\/g, "/");
  return (
    /(^|\/)team-documents(\/|$)/.test(normalized) ||
    /(^|\/)team-knowledge(\/|$)/.test(normalized) ||
    normalized.includes("/team-sync/documents") ||
    normalized.includes("/team-sync/knowledge")
  );
}

/** Keep agents on document_search / knowledge_search. File tools see only
 *  whatever happens to be downloaded on this machine, and they skip ACL. */
function teamLibraryToolBlock(toolName: string, input: unknown): string | undefined {
  const name = normalizeSessionScopedToolName(toolName);
  if (!TEAM_LIBRARY_FILE_TOOLS.has(name)) return undefined;
  const parts: string[] = [];
  collectToolPathStrings(input, parts);
  if (!parts.some(touchesTeamLibrary)) return undefined;
  if (name === "write" || name === "edit") {
    return "Do not write team-knowledge/ or team-documents/ with file tools. Propose pages through the knowledge inbox; a conclusion from this session goes to documents/会话结论/.";
  }
  return "Do not open team-knowledge/ or team-documents/ with file tools. Use knowledge_search / knowledge_read for the vault, and document_search / document_read for the documents library.";
}

function normalizeSessionScopedToolName(name: string): string {
  const raw = name.trim();
  if (!raw) return "";
  if (raw.startsWith("mcp__")) {
    const parts = raw.split("__");
    const last = parts[parts.length - 1]?.trim();
    if (last) return last;
  }
  return raw.split("/").pop()?.trim() ?? raw;
}

function isSessionScopedTool(name: string): boolean {
  return SESSION_SCOPED_TOOLS.has(normalizeSessionScopedToolName(name));
}

function backendSessionIdFromContext(ctx?: ExtensionContext): string | undefined {
  return ctx?.ui?.sessionId?.trim() || undefined;
}

/** pi marks a captured ExtensionContext stale after session replace/reload. */
function isStaleExtensionCtxError(e: unknown): boolean {
  const msg = String((e as { message?: unknown })?.message ?? e);
  return (
    msg.includes("stale after session replacement") ||
    msg.includes("extension ctx is stale")
  );
}

async function resolveTeamcluSessionId(backendSessionId: string): Promise<string> {
  const baseUrl = process.env.TEAMCLU_RUNTIME_CONTEXT_URL?.trim()?.replace(/\/$/, "");
  const token = process.env.TEAMCLU_RUNTIME_CONTEXT_TOKEN?.trim();
  const generationId = process.env.TEAMCLU_HOST_GENERATION_ID?.trim();
  const backendKind = process.env.TEAMCLU_AGENT_BACKEND?.trim();
  const sessionId = backendSessionId.trim();
  if (!baseUrl || !token || !generationId || !backendKind || !sessionId) {
    throw new Error("session_context_unavailable");
  }
  const resp = await fetch(`${baseUrl}/internal/runtime-context/resolve`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      backendSessionId: sessionId,
      hostGenerationId: generationId,
      backendKind,
    }),
  });
  if (!resp.ok) {
    throw new Error("session_context_unavailable");
  }
  const body = (await resp.json()) as { teamcluSessionId?: string };
  const teamcluSessionId = String(body?.teamcluSessionId ?? "").trim();
  if (!teamcluSessionId) {
    throw new Error("session_context_unavailable");
  }
  return teamcluSessionId;
}

// ---------------------------------------------------------------------------
// Cloud access token: fetched from amuxd on demand, redacted from tool results
// ---------------------------------------------------------------------------
//
// The daemon's cloud JWT used to sit in a `0600` file advertised to every agent
// as `TC_ACCESS_TOKEN_FILE`. That file was readable by every process of the OS
// user, not just the hosts amuxd spawned, so it is gone: a skill that needs the
// token asks `/internal/runtime-context/cloud-token`
// (docs/architecture/personal-env-and-runtime-env.md §1.1).
//
// How the daemon knows who is asking depends on the platform. On unix it is
// the socket in `TEAMCLU_RUNTIME_CONTEXT_SOCK`, where the kernel reports the
// caller's pid and the daemon walks its ancestry to a host it spawned — the
// one thing another process of this OS user cannot fake. A secret in our
// environment would not do: every same-user process can read it (`sysctl
// KERN_PROCARGS2` on macOS, `/proc/<pid>/environ` on Linux), and it has to be
// in the environment for the skills we run to use it. Windows has no such
// socket and keeps the loopback TCP route with the runtime-context bearer.
//
// What comes back is still the daemon's full identity for up to an hour, so
// the `tool_result` hook keeps it out of transcripts: every token the daemon
// has issued to this host, and the host's own runtime-context token, are
// replaced with a placeholder before the model — and the session file, and the
// cloud transcript — see the tool output.

const REDACTED_CLOUD_TOKEN = "[teamclu:cloud-access-token redacted]";
/** Three base64url segments, the first starting with `{"` — the shape of any
 *  JWT the daemon could hand out. Only a trigger to re-ask the daemon what it
 *  has issued; redaction itself is by exact match, never by shape. */
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/** Every cloud token this host has seen the daemon issue, plus the host's own
 *  runtime-context token. Never evicted: an expired token in a transcript is
 *  still a credential for the minutes it has left, and the set stays small
 *  (one new token an hour). */
const knownCloudTokens = new Set<string>();
let knownCloudTokensRefresh: Promise<void> | undefined;

function rememberCloudToken(token: string | undefined): void {
  const trimmed = token?.trim();
  if (trimmed && trimmed.length >= 16) knownCloudTokens.add(trimmed);
}

/** How this host reaches amuxd for the cloud access token (see the section
 *  comment above). `undefined` when this is not an amuxd-spawned host. The
 *  socket wins whenever it is set: on unix the TCP route issues nothing. */
type CloudTokenRoute =
  | { kind: "unix-socket"; socketPath: string }
  | {
      kind: "tcp-bearer";
      baseUrl: string;
      token: string;
      generationId: string;
      backendKind: string;
    };

function cloudTokenRoute(env: Record<string, string | undefined>): CloudTokenRoute | undefined {
  const socketPath = env.TEAMCLU_RUNTIME_CONTEXT_SOCK?.trim();
  if (socketPath) return { kind: "unix-socket", socketPath };
  const baseUrl = env.TEAMCLU_RUNTIME_CONTEXT_URL?.trim()?.replace(/\/$/, "");
  const token = env.TEAMCLU_RUNTIME_CONTEXT_TOKEN?.trim();
  const generationId = env.TEAMCLU_HOST_GENERATION_ID?.trim();
  const backendKind = env.TEAMCLU_AGENT_BACKEND?.trim();
  if (!baseUrl || !token || !generationId || !backendKind) return undefined;
  return { kind: "tcp-bearer", baseUrl, token, generationId, backendKind };
}

/** `POST /internal/runtime-context/cloud-token` over the Unix socket, which
 *  `fetch` cannot address. The body on a 2xx, `undefined` otherwise. */
function cloudTokenOverUnixSocket(socketPath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath,
        path: "/internal/runtime-context/cloud-token",
        method: "POST",
        headers: { Accept: "text/plain", "Content-Length": "0" },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? Buffer.concat(chunks).toString("utf8") : undefined);
        });
        res.on("error", () => resolve(undefined));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(undefined));
    req.end();
  });
}

/** Ask amuxd for its current cloud access token. `undefined` when this is not
 *  an amuxd-spawned host (no runtime-context env) or the daemon refused. */
async function fetchCloudAccessToken(): Promise<string | undefined> {
  const route = cloudTokenRoute(process.env);
  if (!route) return undefined;
  try {
    if (route.kind === "unix-socket") {
      const text = (await cloudTokenOverUnixSocket(route.socketPath))?.trim();
      return text || undefined;
    }
    const resp = await fetch(`${route.baseUrl}/internal/runtime-context/cloud-token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${route.token}`,
        "Content-Type": "application/json",
        Accept: "text/plain",
      },
      body: JSON.stringify({ hostGenerationId: route.generationId, backendKind: route.backendKind }),
    });
    if (!resp.ok) return undefined;
    const text = (await resp.text()).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** Refresh the known set from the daemon, coalescing concurrent callers. */
function refreshKnownCloudTokens(): Promise<void> {
  if (!knownCloudTokensRefresh) {
    knownCloudTokensRefresh = fetchCloudAccessToken()
      .then(rememberCloudToken)
      .finally(() => {
        knownCloudTokensRefresh = undefined;
      });
  }
  return knownCloudTokensRefresh;
}

/** Does `text` carry a JWT that is not (yet) in `known`? The daemon rotates
 *  its token hourly, so a skill may print one issued since we last asked. */
function unknownJwtIn(text: string, known: Set<string>): boolean {
  for (const m of text.match(JWT_LIKE) ?? []) {
    if (!known.has(m)) return true;
  }
  return false;
}

/** Replace every known token in `text`. Exact match only. */
function redactKnownCloudTokens(text: string, tokens: Iterable<string>): string {
  let out = text;
  for (const token of tokens) {
    if (token && out.includes(token)) out = out.split(token).join(REDACTED_CLOUD_TOKEN);
  }
  return out;
}

/** Redact a tool result's text parts and structured content. `undefined` when
 *  nothing matched, so pi keeps the original. Images pass through untouched. */
function redactToolResult(
  content: PiToolContent[],
  structuredContent: unknown,
  tokens: Iterable<string>,
): { content: PiToolContent[]; structuredContent: unknown } | undefined {
  let changed = false;
  const nextContent = content.map((part) => {
    if (!part || part.type !== "text" || typeof part.text !== "string") return part;
    const text = redactKnownCloudTokens(part.text, tokens);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  let nextStructured = structuredContent;
  if (structuredContent !== undefined) {
    const raw = JSON.stringify(structuredContent);
    const scrubbed = typeof raw === "string" ? redactKnownCloudTokens(raw, tokens) : raw;
    if (scrubbed !== raw) {
      changed = true;
      nextStructured = JSON.parse(scrubbed);
    }
  }
  if (!changed) return undefined;
  return { content: nextContent, structuredContent: nextStructured };
}

interface CachedSessionPrompt {
  rosterVersion: string;
  append: string;
}

// One append per host generation and backend session. The value stays put
// until the roster fingerprint changes: rewriting the system prompt drops the
// provider prompt cache (#1821), and a join/leave/rename is the only change
// that has to show up in `Participants:` (#2403).
const sessionPromptAppendByCacheKey = new Map<string, CachedSessionPrompt>();

function sessionPromptCacheKey(backendSessionId: string): string | undefined {
  const generationId = process.env.TEAMCLU_HOST_GENERATION_ID?.trim();
  const sessionId = backendSessionId.trim();
  if (!generationId || !sessionId) return undefined;
  return `${generationId}:${sessionId}`;
}

async function fetchSessionPromptAppend(backendSessionId: string): Promise<string | undefined> {
  const cacheKey = sessionPromptCacheKey(backendSessionId);
  const cached = cacheKey ? sessionPromptAppendByCacheKey.get(cacheKey) : undefined;

  const baseUrl = process.env.TEAMCLU_RUNTIME_CONTEXT_URL?.trim()?.replace(/\/$/, "");
  const token = process.env.TEAMCLU_RUNTIME_CONTEXT_TOKEN?.trim();
  const generationId = process.env.TEAMCLU_HOST_GENERATION_ID?.trim();
  const backendKind = process.env.TEAMCLU_AGENT_BACKEND?.trim();
  const sessionId = backendSessionId.trim();
  if (!baseUrl || !token || !generationId || !backendKind || !sessionId) {
    return cached?.append;
  }
  try {
    const resp = await fetch(`${baseUrl}/internal/runtime-context/session-prompt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        backendSessionId: sessionId,
        hostGenerationId: generationId,
        backendKind,
        ...(cached?.rosterVersion ? { knownRosterVersion: cached.rosterVersion } : {}),
      }),
    });
    if (!resp.ok) {
      return cached?.append;
    }
    const body = (await resp.json()) as {
      appendSystemPrompt?: string;
      rosterResolved?: boolean;
      rosterVersion?: string;
      rosterUnchanged?: boolean;
      knowledgeMode?: string | null;
    };
    knowledgeGate.setMode(sessionId, body?.knowledgeMode);
    const version = String(body?.rosterVersion ?? "").trim();
    // Same roster: keep the bytes already injected. A freshly built append can
    // differ in the app-workspace snapshot even when the seats did not, and
    // that would bust the prompt cache on a turn that changed nothing.
    if (cached && version && version === cached.rosterVersion) {
      return cached.append;
    }
    const append = String(body?.appendSystemPrompt ?? "").trim();
    if (!append || body?.rosterResolved !== true || !version) {
      return cached?.append;
    }
    if (cacheKey) {
      sessionPromptAppendByCacheKey.set(cacheKey, { rosterVersion: version, append });
    }
    return append;
  } catch {
    return cached?.append;
  }
}

async function injectSessionIdForTool(
  toolName: string,
  params: Record<string, unknown>,
  backendSessionId?: string,
): Promise<Record<string, unknown>> {
  if (!isSessionScopedTool(toolName)) {
    return params ?? {};
  }
  const next = { ...(params ?? {}) };
  const explicit = String(next.session_id ?? next.sessionId ?? "").trim();
  if (explicit) {
    return next;
  }
  if (!backendSessionId?.trim()) {
    throw new Error("session_context_unavailable");
  }
  next.session_id = await resolveTeamcluSessionId(backendSessionId);
  return next;
}

function sessionContextUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: "session_context_unavailable: Unable to determine the TeamClu session for this tool call.",
      },
    ],
    isError: true,
  };
}

/** Tools whose `command` input is a shell command line. pi registers
 * `powershell` alongside `bash` on Windows (see `assets/pi-host/host.mjs`). */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/**
 * Pi's shell schema leaves `timeout` optional and applies no default, so a
 * hung command never returns. `tool_call` is the supported place to change
 * arguments: mutate `event.input` in place. Pi then kills that process tree
 * and returns the timeout as a tool error, and the agent loop continues.
 * Twenty-five minutes sits under the desktop 30-minute idle detach. A timeout
 * the model already set is left alone.
 */
const DEFAULT_SHELL_TIMEOUT_SECS = 1500;

function applyDefaultShellTimeout(
  toolName: string,
  input: { timeout?: unknown } | undefined,
): void {
  if (!input || !SHELL_TOOLS.has(toolName) || input.timeout != null) return;
  input.timeout = DEFAULT_SHELL_TIMEOUT_SECS;
}

// ---------------------------------------------------------------------------
// Team shared LLM provider
// ---------------------------------------------------------------------------

/**
 * Register the team's shared LLM gateway as a pi provider, mirroring how
 * opencode gets `provider.team`. amuxd sets `TEAMCLU_TEAM_PROVIDER` (from the
 * cloud-resolved managed LLM) to a JSON payload:
 *   { name, baseUrl, apiKeyEnv, models: [{ id, name }] }
 * The secret is never embedded — `apiKeyEnv` names an env var (`tc_api_key`,
 * derived from actor_id, already injected by amuxd) that pi interpolates via
 * `${...}`, the same key opencode uses. Absent/invalid env ⇒ no-op.
 */
function registerTeamProvider(pi: ExtensionAPI): void {
  // Every outcome is logged (stderr lands in amuxd's log as `WARN pi_rpc`).
  // A host without team models used to look identical whether the payload
  // was missing, unparsable, empty, or registered without its credential —
  // and on Windows that was exactly the question nobody could answer.
  const raw = process.env.TEAMCLU_TEAM_PROVIDER;
  if (!raw) {
    console.error("[teamclu] team provider: TEAMCLU_TEAM_PROVIDER not set; no team models");
    return;
  }
  let cfg: {
    name?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    models?: Array<{ id?: string; name?: string }>;
  };
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    console.error(`[teamclu] team provider: invalid TEAMCLU_TEAM_PROVIDER: ${e}`);
    return;
  }
  if (!cfg.baseUrl || !Array.isArray(cfg.models) || cfg.models.length === 0) {
    console.error(
      `[teamclu] team provider: skipped (baseUrl=${cfg.baseUrl ? "set" : "missing"}, ` +
        `models=${Array.isArray(cfg.models) ? cfg.models.length : "missing"})`,
    );
    return;
  }
  const apiKeyEnv = cfg.apiKeyEnv || "tc_api_key";
  const models = cfg.models
    .filter((m) => m && m.id)
    .map((m) => ({
      id: m.id as string,
      name: m.name || (m.id as string),
      reasoning: false,
      // Every team tier shares this entry. pi omits images unless "image" is listed.
      input: ["text", "image"] as string[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 235000,
      maxTokens: 16000,
    }));
  if (models.length === 0) {
    console.error("[teamclu] team provider: skipped (no model has an id)");
    return;
  }
  // Presence only, never the value. Without it pi registers the provider and
  // then lists none of its models as available.
  const keyBound = Boolean(process.env[apiKeyEnv]);
  try {
    pi.registerProvider("team", {
      name: cfg.name || "Team",
      baseUrl: cfg.baseUrl,
      apiKey: `\${${apiKeyEnv}}`,
      api: "openai-completions",
      models,
    });
    console.error(
      `[teamclu] team provider: registered ${models.length} model(s) ` +
        `[${models.map((m) => m.id).join(",")}], ${apiKeyEnv} ${keyBound ? "bound" : "NOT bound"}`,
    );
  } catch (e) {
    console.error(`[teamclu] registerProvider(team) failed: ${e}`);
  }
}

// ---------------------------------------------------------------------------
// MCP client (official @modelcontextprotocol/sdk)
// ---------------------------------------------------------------------------

/**
 * pi ≥ 0.99 bundles an MCP extension, but only the `pi` CLI loads it (it reads
 * `mcp.json`); the SDK host (`assets/pi-host/host.mjs`) does not, and the
 * workspace's MCP config is amuxd's, not pi's. This section is the client the
 * host uses: it connects to every
 * server the workspace configures and republishes their tools as pi tools, so
 * a workspace presents the same tool set on pi as it does on opencode.
 *
 * The SDK is installed next to this file by `amuxd pi install`
 * (`pi_install::mcp_sdk`); pi resolves the bare import from
 * `<cache>/pi/extensions/node_modules`. The import is dynamic and guarded on
 * purpose: a missing SDK must cost MCP tools only, not the permission gate and
 * the question tool that share this extension and have nothing to do with MCP.
 */
type Sdk = {
  Client: any;
  StdioClientTransport: any;
  StreamableHTTPClientTransport: any;
  SSEClientTransport: any;
  ToolListChangedNotificationSchema: any;
  auth: any;
};

const SDK_STATE: { promise: Promise<Sdk | null> | null } = ((globalThis as any).__teamcluMcpSdk ??= {
  promise: null,
});

function loadSdk(): Promise<Sdk | null> {
  SDK_STATE.promise ??= (async () => {
    try {
      const [client, stdio, streamable, sse, types, auth] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/client/stdio.js"),
        import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
        import("@modelcontextprotocol/sdk/client/sse.js"),
        import("@modelcontextprotocol/sdk/types.js"),
        import("@modelcontextprotocol/sdk/client/auth.js"),
      ]);
      return {
        Client: (client as any).Client,
        StdioClientTransport: (stdio as any).StdioClientTransport,
        StreamableHTTPClientTransport: (streamable as any).StreamableHTTPClientTransport,
        SSEClientTransport: (sse as any).SSEClientTransport,
        ToolListChangedNotificationSchema: (types as any).ToolListChangedNotificationSchema,
        auth,
      };
    } catch (e) {
      console.error(
        "[teamclu] @modelcontextprotocol/sdk is not resolvable next to this extension; " +
          `MCP tools are unavailable. Run \`amuxd pi install\` to repair. (${e})`,
      );
      return null;
    }
  })();
  return SDK_STATE.promise as Promise<Sdk | null>;
}

/** `${VAR}` / `$VAR` against the pi process env (which amuxd populated with
 *  team/personal secrets). Used for a local server's `environment` and for a
 *  remote server's `headers`, which carry tokens the same way. */
function resolveVars(raw: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") continue;
    out[k] = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
      const name = a || b;
      return process.env[name] ?? "";
    });
  }
  return out;
}

/**
 * The environment a stdio server is spawned with.
 *
 * The SDK defaults to `getDefaultEnvironment()` — a small allow-list — where
 * this extension previously spawned children with the full `process.env`. That
 * difference is not cosmetic: amuxd injects the team API key, provider
 * credentials and an enriched PATH into pi's environment, and every one of
 * them would vanish from MCP servers under the SDK default.
 *
 * One exception: the runtime-context token goes to `teamclu-introspect` only.
 * The desktop app lets that sidecar change things — deploy an app, edit MCP
 * config — only when it presents this host's token, so handing the token to
 * every server would hand that permission to any third-party `npx` package a
 * workspace configures.
 */
const INTROSPECT_SERVER = "teamclu-introspect";
const INTROSPECT_ONLY_ENV = ["TEAMCLU_RUNTIME_CONTEXT_TOKEN"];

function childEnv(
  label: string,
  environment: Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  if (label !== INTROSPECT_SERVER) {
    for (const k of INTROSPECT_ONLY_ENV) delete out[k];
  }
  return { ...out, ...resolveVars(environment) };
}

type LocalServerSpec = {
  type?: "local";
  command: string[];
  environment?: Record<string, unknown>;
};
type RemoteServerSpec = {
  type: "remote";
  url: string;
  headers?: Record<string, unknown>;
};
type McpServerSpec = LocalServerSpec | RemoteServerSpec;

function isRemote(spec: McpServerSpec): spec is RemoteServerSpec {
  return (spec as RemoteServerSpec).type === "remote";
}

type McpTool = { name: string; description?: string; inputSchema?: unknown };

/** Cap on `tools/list` pages, so a server that always returns a cursor cannot
 *  hang session startup. */
const MAX_TOOL_PAGES = 50;

/** Upper bound on one MCP tool call that keeps reporting progress. */
const MCP_CALL_MAX_TOTAL_MS = 60 * 60_000;

type McpOAuth = ReturnType<typeof createMcpOAuth>;

function oauthFor(label: string, spec: McpServerSpec, sdk: Sdk): McpOAuth | null {
  if (!isRemote(spec)) return null;
  const headers = resolveVars(spec.headers);
  return headersHaveAuthorization(headers) ? null : createMcpOAuth(label, spec.url, sdk.auth, { headers });
}

/** One connected MCP server. */
class McpBridge {
  private constructor(
    readonly client: any,
    readonly label: string,
    private readonly oauth: McpOAuth | null = null,
  ) {}

  /** `e`, or the OAuth outcome behind it. */
  explain(e: unknown): unknown {
    return this.oauth ? this.oauth.explain(e) : e;
  }

  static async connect(label: string, spec: McpServerSpec, sdk: Sdk): Promise<McpBridge> {
    const make = () =>
      new sdk.Client({ name: "teamclu-pi-extension", version: "1.0.0" }, { capabilities: {} });
    if (isRemote(spec)) {
      const url = new URL(spec.url);
      const headers = resolveVars(spec.headers);
      const requestInit = { headers };
      // OAuth lives in `fetch`, so the transport never starts a flow itself.
      const oauth = oauthFor(label, spec, sdk);
      const transportOpts = oauth ? { requestInit, fetch: oauth.fetch } : { requestInit };
      const connectRemote = async (Transport: any) => {
        const client = make();
        try {
          await client.connect(new Transport(url, transportOpts));
          return new McpBridge(client, label, oauth);
        } catch (e) {
          throw oauth ? oauth.explain(e) : e;
        }
      };
      try {
        return await connectRemote(sdk.StreamableHTTPClientTransport);
      } catch (e) {
        // A 401 is an auth challenge, not a transport mismatch. Falling
        // through to SSE would hide it.
        if (mcpOAuthErrorCode(e) || (oauth && (e as any)?.code === 401)) throw e;
        // Servers that only speak the older HTTP+SSE transport reject the
        // streamable POST. A fresh Client per attempt: one whose connect threw
        // already holds a dead transport.
        const bridge = await connectRemote(sdk.SSEClientTransport);
        console.error(`[teamclu] MCP ${label}: streamable HTTP failed, using SSE (${e})`);
        return bridge;
      }
    }
    const [command, ...args] = spec.command;
    const client = make();
    const transport = new sdk.StdioClientTransport({
      command,
      args,
      env: childEnv(label, spec.environment),
      // The server's own stderr belongs in pi's, which amuxd captures.
      stderr: "inherit",
    });
    const started = Date.now();
    // `connect` spawns the server and then runs the initialize handshake; log
    // the pid as soon as the spawn has happened so a server that never answers
    // still leaves its pid in the log.
    const connecting = client.connect(transport);
    queueMicrotask(() => mcpTiming(label, `spawned pid=${transport.pid ?? "?"} cmd=${command}`));
    await connecting;
    mcpTiming(label, `initialized pid=${transport.pid ?? "?"} in ${Date.now() - started}ms`);
    return new McpBridge(client, label);
  }

  /** Every tool, following `nextCursor`. Servers with more tools than one page
   *  used to silently expose only the first page. */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await this.client.listTools(cursor ? { cursor } : {});
      for (const tool of result?.tools ?? []) {
        if (tool && typeof tool.name === "string") tools.push(tool);
      }
      cursor = result?.nextCursor;
      if (!cursor) return tools;
    }
    console.error(`[teamclu] MCP ${this.label}: stopped paginating tools after ${MAX_TOOL_PAGES} pages`);
    return tools;
  }

  onToolListChanged(sdk: Sdk, handler: () => void): void {
    try {
      this.client.setNotificationHandler(sdk.ToolListChangedNotificationSchema, () => handler());
    } catch (e) {
      // A server that never sends the notification is normal; a client that
      // cannot register the handler is not fatal either.
      console.error(`[teamclu] MCP ${this.label}: tools/list_changed handler unavailable (${e})`);
    }
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    return this.client.callTool({ name, arguments: args ?? {} }, undefined, {
      signal,
      // A tool that reports progress is working, not stuck. The SDK only sends
      // a progressToken — the server's cue that progress is wanted — when
      // `onprogress` is set, so without it this reset never fired and every
      // call died at the SDK's 60 s default. A TeamClu app deploy (build,
      // upload, finalize) takes minutes; teamclu-introspect heartbeats while a
      // call runs, so the 60 s now means "silent for 60 s", not "slow".
      onprogress: () => {},
      resetTimeoutOnProgress: true,
      // Still bounded: a server that heartbeats forever cannot hold a turn
      // longer than the slowest deploy the desktop allows (a container build
      // is given 50 minutes).
      maxTotalTimeout: MCP_CALL_MAX_TOTAL_MS,
    });
  }

  /** Run `handler` once the connection closes: the server exited, the remote
   *  dropped us, or `close()` was called. The SDK clears its transport at that
   *  point and every later request fails with "Not connected", so the caller
   *  has to replace this bridge rather than keep using it. */
  onClose(handler: () => void): void {
    const previous = this.client.onclose;
    this.client.onclose = () => {
      previous?.();
      handler();
    };
  }

  async close(): Promise<void> {
    try {
      await this.client.close();
    } catch {
      // Already gone: nothing to do.
    }
  }
}

/** Last-resort cap so any MCP tool that inlines too much still cannot blow
 *  the model context. Introspect get_draft stays under 64 KiB; this fuse is
 *  128 KiB and replaces the payload with a structured envelope — never a
 *  sliced JSON string. */
const MAX_TOOL_RESULT_BYTES = 128 * 1024;

function budgetExceededEnvelope(originalBytes: number): string {
  return JSON.stringify({
    truncated: true,
    reason: "response_budget_exceeded",
    originalBytes,
    hint: "Use a narrower query or read_draft_file with a specific path",
  });
}

function capToolText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_TOOL_RESULT_BYTES) return text;
  return budgetExceededEnvelope(bytes.length);
}

/** MCP tool result → pi tool result content. */
function toPiContent(result: any): PiToolContent[] {
  const out: PiToolContent[] = [];
  for (const part of Array.isArray(result?.content) ? result.content : []) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      out.push({ type: "text", text: capToolText(part.text) });
    } else if (part.type === "image" && typeof part.data === "string") {
      // pi accepts image content in tool results and normalizes oversized ones
      // (`normalizeToolResultImages`, which names MCP bridges as a source).
      // Stringifying these — what this bridge used to do — turned a screenshot
      // into a wall of base64 JSON. Do not cap image payloads here.
      out.push({ type: "image", data: part.data, mimeType: part.mimeType || "image/png" });
    } else if (part.type === "resource" && typeof part.resource?.text === "string") {
      out.push({ type: "text", text: capToolText(part.resource.text) });
    } else {
      out.push({ type: "text", text: capToolText(JSON.stringify(part)) });
    }
  }
  if (out.length === 0 && result?.structuredContent !== undefined) {
    out.push({ type: "text", text: capToolText(JSON.stringify(result.structuredContent)) });
  }
  if (out.length === 0) {
    out.push({ type: "text", text: capToolText(JSON.stringify(result ?? null)) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tool names
// ---------------------------------------------------------------------------

/** Names the model is allowed to call: providers reject anything else, and pi
 *  keys its tool registry by name. */
function sanitizeToolName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return safe.length > 0 ? safe : "tool";
}

/** Which `<label>:<tool>` currently owns a registered name. Process-wide for
 *  the same reason the bridge registry is: pi re-runs this extension's entry
 *  point per session, and a name must resolve to the same server every time. */
const TOOL_OWNERS: Map<string, string> = ((globalThis as any).__teamcluMcpToolOwners ??= new Map());

/**
 * The name a server's tool is registered under.
 *
 * Identity for the common case — `browser_click` stays `browser_click`, so
 * skills and prompts that name a tool keep working. Only an actual clash with
 * a different server takes the qualified name, and the first claimant is never
 * renamed, which keeps the outcome independent of registration order.
 */
function registeredName(label: string, original: string): string {
  const owner = `${label}:${original}`;
  const base = sanitizeToolName(original);
  const held = TOOL_OWNERS.get(base);
  if (held === undefined || held === owner) {
    TOOL_OWNERS.set(base, owner);
    return base;
  }
  for (const candidate of [
    sanitizeToolName(`${label}_${original}`),
    ...Array.from({ length: 8 }, (_, i) => sanitizeToolName(`${label}_${original}_${i + 2}`)),
  ]) {
    const owned = TOOL_OWNERS.get(candidate);
    if (owned === undefined || owned === owner) {
      TOOL_OWNERS.set(candidate, owner);
      return candidate;
    }
  }
  console.error(`[teamclu] MCP ${label}: cannot find a free name for tool ${original}`);
  return base;
}

/** Give up the names a server held, so a renamed or removed server does not
 *  keep pushing its replacement into a qualified name forever. */
function releaseToolNames(label: string): void {
  const prefix = `${label}:`;
  for (const [name, owner] of [...TOOL_OWNERS]) {
    if (owner.startsWith(prefix)) TOOL_OWNERS.delete(name);
  }
}

// ---------------------------------------------------------------------------
// Bridge registry
// ---------------------------------------------------------------------------

/**
 * Process-wide MCP bridge registry.
 *
 * # Why this is global rather than per-extension-instance
 *
 * pi runs this extension's entry point again for every new session, on the SAME
 * process. Each run used to spawn a fresh child for every configured server and
 * leave the previous ones running: a live process tree showed one `pi` with two
 * complete sets of MCP children, and a third session would have added a third.
 *
 * The cost was the whole of the "first message is slow" complaint. Measured on
 * this machine, `new_session` scaled linearly with the number of npx-based
 * servers — ~4s each, serially:
 *
 *   0 npx servers →   ~50ms
 *   1 npx server  →  ~4100ms
 *   3 npx servers → ~11000ms
 *
 * Keyed on `globalThis` rather than a module-level `const` because a re-import
 * would give the module fresh state, and re-import is exactly the case this has
 * to survive.
 */
type BridgeEntry = {
  /** Resolves once the client has completed the MCP handshake. Held as a
   *  promise, not a value, because a cache hit registers tools before the
   *  connection is even attempted. */
  ready: Promise<McpBridge>;
  /** The spec that produced this bridge; a change means reconnect. */
  signature: string;
  tools: McpTool[];
  /** `tools` came from the on-disk cache and no live `tools/list` has
   *  confirmed it yet. */
  provisional: boolean;
  /** The live connection closed after it was made (the server process exited,
   *  or a remote dropped us). The next tool call reconnects; until then `ready`
   *  still holds the dead bridge. Without this a server that died once left
   *  every later call in this host failing with "Not connected" — the entry
   *  stays in the registry and its signature still matches — until pi restarted. */
  stale?: boolean;
  /** Torn down because the server's config changed or it was removed. Never
   *  reconnects: the replacement entry (if any) owns the server now. */
  disposed?: boolean;
  /** A fresh handshake that replaces `ready`; concurrent callers share one. */
  reconnect?: () => Promise<McpBridge>;
  /** Set while the server waits for an interactive OAuth sign-in. The entry
   *  stays registered, offering its cached tools and a sign-in tool. */
  needsAuth?: { cause: unknown };
  /** Runs the interactive sign-in and connects. Only tool calls use it. */
  signIn?: (explicit: boolean, signal?: AbortSignal) => Promise<McpBridge>;
};

const BRIDGE_REGISTRY: Map<string, BridgeEntry> = ((globalThis as any).__teamcluMcpBridges ??=
  new Map());

/** Each entry's current connection, so a close from a bridge that has since
 *  been replaced is ignored. Module-local is enough: an entry and the closures
 *  that read this are created by the same module instance. */
const live = new WeakMap<BridgeEntry, McpBridge>();

function bridgeSignature(spec: McpServerSpec): string {
  return isRemote(spec)
    ? JSON.stringify(["remote", spec.url, spec.headers ?? {}])
    : JSON.stringify(["local", spec.command, spec.environment ?? {}]);
}

// ---------------------------------------------------------------------------
// tools/list cache
// ---------------------------------------------------------------------------

/**
 * Why this cache exists.
 *
 * pi cannot start a session until the extension's entry point returns, and the
 * entry point cannot register a server's tools until `tools/list` answers —
 * which means connecting first. Timed inside pi on this machine, that is where
 * the cold first message goes:
 *
 *   pi boot -> extension loaded    1.05s
 *   remote-tools bridge            0.03s
 *   teamclu-introspect bridge      0.03s
 *   playwright bridge              1.94s
 *   chrome-control bridge          2.14s
 *   autoui bridge                  4.25s   <- the whole wait is this one
 *   entry done                     5.33s
 *
 * The tool list is the only part the entry point actually needs, and it barely
 * changes between runs. Cached on disk it registers instantly and the client
 * connects in the background, taking the slowest server off the critical path.
 * A tool call that arrives before its bridge is ready simply awaits `ready`.
 */
const TOOL_CACHE_DIR = process.env.TEAMCLU_MCP_TOOL_CACHE_DIR;

/** Stable per-signature filename. FNV-1a: no crypto import, and collisions only
 *  cost a cache miss because the stored signature is compared on read. */
function cacheKey(signature: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < signature.length; i++) {
    h ^= signature.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function cachePath(label: string, signature: string): string | null {
  if (!TOOL_CACHE_DIR) return null;
  const safe = label.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${TOOL_CACHE_DIR}/${safe}.${cacheKey(signature)}.json`;
}

function readToolCache(label: string, signature: string): McpTool[] | null {
  const p = cachePath(label, signature);
  if (!p) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    // The signature is stored as well as hashed: a hash collision, or a stale
    // file from an older spec, must miss rather than register wrong tools.
    if (parsed?.signature !== signature) return null;
    const tools = parsed?.tools;
    if (!Array.isArray(tools) || tools.length === 0) return null;
    return tools.filter((t: any) => t && typeof t.name === "string");
  } catch {
    return null;
  }
}

function writeToolCache(label: string, signature: string, tools: McpTool[]): void {
  const p = cachePath(label, signature);
  if (!p || tools.length === 0) return;
  try {
    // Only the fields registration needs; annotations and the rest would bloat
    // the file without changing what gets registered.
    const slim = tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    fs.writeFileSync(p, JSON.stringify({ signature, tools: slim }));
  } catch (e) {
    console.error(`[teamclu] MCP tool cache write failed (${label}): ${e}`);
  }
}

/**
 * One line per MCP startup milestone, tagged with this host's pid so lines from
 * the host amuxd just retired and the one replacing it can be told apart.
 * Diagnostic: the Windows install smoke showed a session attach waiting ~11s
 * longer on beta.123 than beta.122, and nothing in the log said which server
 * held it up or whose child it was.
 */
function mcpTiming(label: string, what: string): void {
  console.error(`[teamclu] MCP ${label}: ${what} (host pid=${process.pid})`);
}

/** How long one tool call waits for the user to finish a browser sign-in. */
const MCP_SIGN_IN_WAIT_MS = 2 * 60_000;

/**
 * How long a session start waits for a server it has never listed before.
 * Long enough for a local binary (teamclu-introspect: ~100ms), far short of an
 * npx install (4–16s cold). See the no-cache branch of `ensureBridge`.
 */
const MCP_COLD_START_GRACE_MS = 3_000;

/** Connect and list, or throw. */
async function handshake(
  label: string,
  spec: McpServerSpec,
  sdk: Sdk,
): Promise<{ bridge: McpBridge; tools: McpTool[] }> {
  const started = Date.now();
  const bridge = await McpBridge.connect(label, spec, sdk);
  try {
    const tools = await bridge.listTools();
    mcpTiming(label, `listed ${tools.length} tool(s); handshake ${Date.now() - started}ms`);
    return { bridge, tools };
  } catch (e) {
    void bridge.close(); // never leak a connection whose listing failed
    throw bridge.explain(e);
  }
}

/**
 * Get a bridge entry for `label`, connecting only when there is not already one
 * with the same spec. A changed spec tears the old one down first — that is
 * what makes an MCP config edit take effect without restarting pi.
 *
 * Returns as soon as a tool list is known: from the live registry, from the
 * on-disk cache (connecting in the background), or — only on the very first run
 * for a given spec — from a full handshake, if it finishes within
 * `MCP_COLD_START_GRACE_MS`. A slower first handshake returns an empty,
 * provisional entry and registers the tools when it lands.
 */
async function ensureBridge(label: string, spec: McpServerSpec, sdk: Sdk): Promise<BridgeEntry> {
  const signature = bridgeSignature(spec);
  const existing = BRIDGE_REGISTRY.get(label);
  if (existing) {
    if (existing.signature === signature) {
      // Another host may have signed in since this one was refused.
      if (existing.needsAuth && existing.reconnect && oauthFor(label, spec, sdk)?.hasTokens()) {
        existing.reconnect().catch(() => {});
      }
      return existing;
    }
    disposeEntry(existing);
    BRIDGE_REGISTRY.delete(label);
  }

  const watchToolList = (entry: BridgeEntry, bridge: McpBridge) => {
    bridge.onToolListChanged(sdk, () => {
      void bridge
        .listTools()
        .then((tools) => {
          entry.tools = tools;
          entry.provisional = false;
          writeToolCache(label, signature, tools);
          // Newly announced tools have to be registered on the extension
          // instance that is live now; the one this bridge was created from
          // may belong to a session that has since ended.
          const target = WATCH_STATE.target;
          if (target) registerBridgeTools(target.pi, target.ownTools, label, entry);
        })
        .catch((e) => console.error(`[teamclu] MCP ${label}: tools/list_changed refresh failed: ${e}`));
    });
  };

  // `bridge` is now the entry's live connection: follow its tool list, and
  // mark the entry stale if the connection closes underneath it.
  const adopt = (entry: BridgeEntry, bridge: McpBridge) => {
    live.set(entry, bridge);
    watchToolList(entry, bridge);
    bridge.onClose(() => {
      // A close we asked for (dispose), or one from a bridge already replaced.
      if (entry.disposed || live.get(entry) !== bridge) return;
      entry.stale = true;
      mcpTiming(label, "connection closed; the next tool call reconnects");
    });
  };

  const oauth = oauthFor(label, spec, sdk);

  /** Parks the entry until someone signs in. False for any other failure. */
  const awaitSignIn = (entry: BridgeEntry, e: unknown): boolean => {
    if (!oauth || mcpOAuthErrorCode(e) !== "required") return false;
    entry.needsAuth = { cause: e };
    entry.stale = true;
    mcpTiming(label, "sign-in required; waiting for the user to ask for it");
    const target = WATCH_STATE.target;
    if (target && !entry.disposed) {
      try {
        registerBridgeTools(target.pi, target.ownTools, label, entry);
      } catch (err) {
        console.error(`[teamclu] MCP ${label}: cannot register the sign-in tool (${err})`);
      }
    }
    return true;
  };

  let inFlight: Promise<McpBridge> | undefined;

  const armSignIn = (entry: BridgeEntry) => {
    if (!oauth) return;
    entry.signIn = async (explicit, signal) => {
      if (entry.disposed) throw new Error(`MCP server ${label} is no longer configured`);
      const tool = signInToolName(label);
      if (!explicit && oauth.coolingDown()) {
        throw new Error(
          `${label} needs the user to sign in, and the last attempt did not finish. ` +
            `Do not retry on your own. When the user wants to sign in, call ${tool}.`,
        );
      }
      if (explicit && !entry.needsAuth) {
        try {
          return await (entry.stale ? entry.reconnect!() : entry.ready);
        } catch (e) {
          if (!(entry as BridgeEntry).needsAuth) throw e;
        }
      }
      const flow = oauth.signIn((entry as BridgeEntry).needsAuth?.cause);
      // Keeps going if this call stops waiting, so a late approval still lands.
      const connected = flow.done.then(async () => {
        // A handshake that began before the tokens landed may still be failing.
        if (inFlight) await inFlight.catch(() => {});
        return entry.reconnect!();
      });
      connected.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const gaveUp = new Promise<"wait">((resolve, reject) => {
        timer = setTimeout(() => resolve("wait"), MCP_SIGN_IN_WAIT_MS);
        onAbort = () => reject(new Error(`Stopped waiting for the ${label} sign-in.`));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const outcome = await Promise.race([connected, gaveUp]);
        if (outcome !== "wait") return outcome;
      } catch (e) {
        if (!mcpOAuthErrorCode(e)) throw e;
        throw new Error(`${(e as Error).message}. Do not retry on your own. When the user wants to try again, call ${tool}.`);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
      const link = await Promise.race([flow.url, Promise.resolve("")]);
      throw new Error(
        `The ${label} sign-in is still waiting for the user. ` +
          (link ? `Give them this link to open in a browser on the computer running this agent: ${link}\n` : "") +
          `End your turn and ask them to tell you when they are done.`,
      );
    };
  };

  const armReconnect = (entry: BridgeEntry) => {
    armSignIn(entry);
    entry.reconnect = () =>
      (inFlight ??= (async () => {
        try {
          let result: Awaited<ReturnType<typeof handshake>>;
          try {
            result = await handshake(label, spec, sdk);
          } catch (e) {
            awaitSignIn(entry, e);
            throw e;
          }
          const { bridge, tools } = result;
          if (entry.disposed) {
            void bridge.close();
            throw new Error(`MCP server ${label} is no longer configured`);
          }
          entry.tools = tools;
          entry.provisional = false;
          entry.ready = Promise.resolve(bridge);
          entry.stale = false;
          entry.needsAuth = undefined;
          writeToolCache(label, signature, tools);
          adopt(entry, bridge);
          // The restarted server may offer tools the old one did not.
          const target = WATCH_STATE.target;
          if (target) registerBridgeTools(target.pi, target.ownTools, label, entry);
          mcpTiming(label, `reconnected; ${tools.length} tool(s)`);
          return bridge;
        } finally {
          inFlight = undefined;
        }
      })());
  };

  const cached = readToolCache(label, signature);
  mcpTiming(label, cached ? "tool cache hit; connecting in the background" : "no tool cache; waiting for the handshake");

  const parked = (cause: unknown): BridgeEntry => {
    const ready: Promise<McpBridge> = Promise.reject(cause);
    ready.catch(() => {});
    const entry: BridgeEntry = {
      ready,
      signature,
      tools: cached ?? [],
      provisional: true,
      stale: true,
      needsAuth: { cause },
    };
    BRIDGE_REGISTRY.set(label, entry);
    armReconnect(entry);
    return entry;
  };
  if (oauth?.needsSignIn()) {
    // Offer the sign-in tool in the first prompt; the probe still notices a
    // server that has stopped asking.
    mcpTiming(label, "sign-in required; waiting for the user to ask for it");
    const entry = parked({ oauthCode: "required" });
    entry.reconnect!().catch(() => {});
    return entry;
  }

  if (cached) {
    const pending = handshake(label, spec, sdk);
    const entry: BridgeEntry = {
      ready: pending.then((r) => r.bridge),
      signature,
      tools: cached,
      provisional: true,
    };
    entry.ready.catch(() => {});
    BRIDGE_REGISTRY.set(label, entry);
    armReconnect(entry);
    // Derived chain, so `entry.ready` keeps its own rejection for awaiting
    // tool calls instead of being swallowed here.
    void pending.then(
      ({ bridge, tools }) => {
        entry.tools = tools;
        entry.provisional = false;
        writeToolCache(label, signature, tools);
        adopt(entry, bridge);
      },
      (e) => {
        if (awaitSignIn(entry, e)) return;
        // Drop the entry so the next session retries rather than inheriting a
        // bridge that will never answer.
        if (BRIDGE_REGISTRY.get(label) === entry) BRIDGE_REGISTRY.delete(label);
        console.error(`[teamclu] MCP bridge failed after cached start (${label}): ${e}`);
      },
    );
    return entry;
  }

  // No cache: the first run for this spec. Wait a little — a local server
  // (teamclu-introspect) answers in ~100ms and should be in the first prompt —
  // but never for an npx install. Those took 4–16s on a fresh Windows runner,
  // all of it inside `new_session`, which pushed StartRuntime past amuxd's 20s
  // RPC deadline (beta.123). Past the grace period the session starts without
  // this server and its tools are registered on the live session once the
  // handshake lands, the same way a `tools/list_changed` refresh is applied.
  const pending = handshake(label, spec, sdk);
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<null>((resolve) => {
    graceTimer = setTimeout(() => resolve(null), MCP_COLD_START_GRACE_MS);
  });
  // A handshake that fails within the grace period still throws to the caller.
  let settled: Awaited<typeof pending> | null;
  try {
    settled = await Promise.race([pending, grace]).finally(() => clearTimeout(graceTimer));
  } catch (e) {
    if (!oauth || mcpOAuthErrorCode(e) !== "required") throw e;
    mcpTiming(label, "sign-in required; waiting for the user to ask for it");
    return parked(e);
  }

  if (settled) {
    const { bridge, tools } = settled;
    writeToolCache(label, signature, tools);
    const entry: BridgeEntry = {
      ready: Promise.resolve(bridge),
      signature,
      tools,
      provisional: false,
    };
    BRIDGE_REGISTRY.set(label, entry);
    armReconnect(entry);
    adopt(entry, bridge);
    return entry;
  }

  const entry: BridgeEntry = {
    ready: pending.then((r) => r.bridge),
    signature,
    tools: [],
    provisional: true,
  };
  // Tool calls await `entry.ready` and see its rejection; nothing else does,
  // so keep a failed background handshake from surfacing as unhandled.
  entry.ready.catch(() => {});
  BRIDGE_REGISTRY.set(label, entry);
    armReconnect(entry);
  mcpTiming(
    label,
    `handshake still running after ${MCP_COLD_START_GRACE_MS}ms; starting the session without its tools`,
  );
  void pending.then(
    ({ bridge, tools }) => {
      // Replaced or removed while connecting: `disposeEntry` closes it.
      if (BRIDGE_REGISTRY.get(label) !== entry) return;
      entry.tools = tools;
      entry.provisional = false;
      writeToolCache(label, signature, tools);
      adopt(entry, bridge);
      // Register on the instance that is live now, as the list_changed path
      // does: the one that started this bridge may belong to an ended session.
      const target = WATCH_STATE.target;
      if (target) registerBridgeTools(target.pi, target.ownTools, label, entry);
      mcpTiming(label, `connected after the session started; registered ${tools.length} tool(s)`);
    },
    (e) => {
      if (awaitSignIn(entry, e)) return;
      // Drop the entry so the next session retries.
      if (BRIDGE_REGISTRY.get(label) === entry) BRIDGE_REGISTRY.delete(label);
      console.error(`[teamclu] MCP bridge failed in the background (${label}): ${e}`);
    },
  );
  return entry;
}

function disposeEntry(entry: BridgeEntry): void {
  entry.disposed = true;
  // The connection may still be opening; close it when it lands either way.
  void entry.ready.then(
    (b) => {
      releaseToolNames(b.label);
      void b.close();
    },
    () => {},
  );
}

/** Tear down bridges whose server is no longer configured. */
function disposeRemovedBridges(configured: Set<string>): void {
  for (const [label, entry] of [...BRIDGE_REGISTRY]) {
    if (configured.has(label)) continue;
    disposeEntry(entry);
    BRIDGE_REGISTRY.delete(label);
  }
}

/**
 * Read the effective MCP file amuxd writes next to `TEAMCLU_MCP_SERVERS`. Its
 * entries were already normalized by `pi_server_spec` (`pi_rpc/mod.rs`); the
 * same rules are applied again — skip the stale `amuxd-remote-tools` entry and
 * `enabled: false`; a `type: "remote"` entry needs a URL, anything else needs a
 * non-empty string `command` array — so a hand-edited or older file cannot
 * bridge a server the initial pass would have rejected.
 *
 * Returns `null` when the file cannot be read or parsed, which the caller must
 * treat as "no information" rather than "no servers". Editors save atomically
 * (write temp, rename), so a read can land mid-write; answering `{}` there
 * would tear down every working bridge over a transient half-written file, and
 * nothing would bring them back until the next edit.
 */
function readMcpServers(configPath: string): Record<string, McpServerSpec> | null {
  let root: any;
  try {
    root = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
  // Valid JSON with no `mcp` section genuinely means "no servers".
  const mcp = root?.mcp;
  if (!mcp || typeof mcp !== "object") return {};
  const out: Record<string, McpServerSpec> = {};
  for (const [name, raw] of Object.entries(mcp)) {
    if (name === "amuxd-remote-tools") continue;
    const spec = normalizeServerSpec(raw);
    if (spec) out[name] = spec;
  }
  return out;
}

/** One config entry (from the env payload or a config reload) → a spec, or
 *  null when it cannot be bridged. */
function normalizeServerSpec(raw: unknown): McpServerSpec | null {
  const spec = raw as any;
  if (!spec || typeof spec !== "object") return null;
  if (spec.enabled === false) return null;
  if (spec.type === "remote") {
    return typeof spec.url === "string" && spec.url.length > 0
      ? { type: "remote", url: spec.url, headers: spec.headers }
      : null;
  }
  const cmd = spec.command;
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((c: unknown) => typeof c === "string")) {
    return null;
  }
  return { type: "local", command: cmd as string[], environment: spec.environment };
}

/** Bring the live bridges in line with `servers`: drop what is gone, connect
 *  what is new, leave unchanged ones alone (the registry decides by signature). */
async function reconcileBridges(
  pi: ExtensionAPI,
  ownTools: Set<string>,
  servers: Record<string, McpServerSpec>,
): Promise<void> {
  const names = Object.keys(servers);
  disposeRemovedBridges(new Set(names));
  const started = Date.now();
  await Promise.all(names.map((name) => bridgeMcpServer(pi, ownTools, name, servers[name])));
  console.error(
    `[teamclu] MCP bridges ready in ${Date.now() - started}ms [${names.join(",")}] (host pid=${process.pid})`,
  );
}

/**
 * The extension instance a config reload should register new tools on.
 *
 * `pi.registerTool` binds to the instance that is passed to the entry point,
 * and the entry point runs again per session — so the watcher, which outlives
 * any one session, cannot capture a `pi` and keep it. It reads the newest one
 * from here instead, which the entry point refreshes on every run.
 */
const WATCH_STATE: {
  target: { pi: ExtensionAPI; ownTools: Set<string> } | null;
  started: boolean;
  close?: () => void;
} = ((globalThis as any).__teamcluMcpWatchState ??= { target: null, started: false });

/**
 * Watch the workspace MCP config and re-bridge on edit.
 *
 * Without this an MCP config change only lands when the pi process itself is
 * replaced, because `TEAMCLU_MCP_SERVERS` is read once at spawn. Watching the
 * *directory* rather than the file is deliberate: editors write config atomically
 * (write temp + rename), which detaches an `fs.watch` bound to the old inode and
 * silently stops delivering events.
 *
 * Idempotent and process-wide: the entry point calls it every session, and only
 * the first call installs anything.
 */
function ensureMcpConfigWatcher(): void {
  if (WATCH_STATE.started) return;
  const configPath = process.env.TEAMCLU_MCP_CONFIG_PATH;
  if (!configPath) return;
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // Not persistent: the watch alone must not keep a host process alive.
    const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
      // A rename fires for the temp file too; only the real name matters.
      if (filename && filename !== base) return;
      if (timer) clearTimeout(timer);
      // One save can fire several events (truncate, write, rename).
      timer = setTimeout(() => {
        timer = null;
        const target = WATCH_STATE.target;
        if (!target) return;
        const servers = readMcpServers(configPath);
        if (!servers) {
          console.error(`[teamclu] MCP config unreadable; keeping current bridges: ${configPath}`);
          return;
        }
        void reconcileBridges(target.pi, target.ownTools, servers).catch((e) =>
          console.error(`[teamclu] MCP config reload failed: ${e}`),
        );
      }, 250);
    });
    WATCH_STATE.started = true;
    WATCH_STATE.close = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      watcher.close();
      WATCH_STATE.started = false;
      WATCH_STATE.close = undefined;
    };
  } catch (e) {
    // No watch ⇒ config changes need a pi restart, as before. Not fatal.
    console.error(`[teamclu] MCP config watch unavailable (${configPath}): ${e}`);
  }
}

/** The SDK's "no transport" rejection. It is raised before anything is sent,
 *  so a call that failed this way never reached the server. */
function isNotConnected(e: unknown): boolean {
  return e instanceof Error && e.message === "Not connected";
}

/**
 * Call `name` on the entry's server, reconnecting first when the last
 * connection is known to have closed.
 *
 * A call that fails with "Not connected" is retried once on a fresh connection:
 * that error means the request was never sent, so the retry cannot run a tool
 * twice. Any other failure, including a connection that drops mid-call, is
 * returned as is. That call may already have done its work on the server,
 * so only the next call reconnects.
 */
async function callBridgeTool(
  entry: BridgeEntry,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  unattended = false,
): Promise<any> {
  const canReconnect = () => !entry.disposed && entry.reconnect !== undefined;
  const connect = async (): Promise<McpBridge> => {
    try {
      // On a cached start the connection may still be opening; this is the only
      // place that waits for it, and only when a tool is actually used.
      return entry.stale && canReconnect() ? await entry.reconnect!() : await entry.ready;
    } catch (e) {
      if (!entry.needsAuth || !entry.signIn || !canReconnect()) throw e;
      if (unattended) throw unattendedSignInError(e);
      return entry.signIn(false, signal);
    }
  };
  const bridge = await connect();
  try {
    return await bridge.callTool(name, args, signal);
  } catch (e) {
    if (!canReconnect()) throw e;
    const cause = bridge.explain(e);
    if (entry.signIn && mcpOAuthErrorCode(cause) === "required") {
      // Refused before the tool ran, so retrying after sign-in is safe.
      entry.needsAuth = { cause };
      entry.stale = true;
      void bridge.close();
      if (unattended) throw unattendedSignInError(cause);
      return (await entry.signIn(false, signal)).callTool(name, args, signal);
    }
    if (!isNotConnected(e)) throw cause;
    entry.stale = true;
    return (await connect()).callTool(name, args, signal);
  }
}

/** Sessions running a cron job: nobody is there to finish a browser sign-in. */
const UNATTENDED_SESSIONS: Set<string> = ((globalThis as any).__teamcluUnattendedSessions ??= new Set());

function isUnattended(ctx?: ExtensionContext): boolean {
  const id = backendSessionIdFromContext(ctx);
  return id !== undefined && UNATTENDED_SESSIONS.has(id);
}

function unattendedSignInError(cause: unknown): Error {
  const what = (cause as Error)?.message ?? "This MCP server needs the user to sign in";
  return new Error(`${what}. Sign-in is unavailable in a scheduled run; the user has to do it from a chat.`);
}

function signInToolName(label: string): string {
  return registeredName(label, `${sanitizeToolName(label).slice(0, 48)}_sign_in`);
}

function registerSignInTool(pi: ExtensionAPI, ownTools: Set<string>, label: string, entry: BridgeEntry): void {
  const name = signInToolName(label);
  ownTools.add(name);
  pi.registerTool({
    name,
    label: name,
    description:
      `Sign in to the ${label} MCP server. Its tools are unavailable until the user signs in. ` +
      `Calling this opens a browser sign-in page on the computer running this agent and waits for approval. ` +
      `Call it only when the user asks to use or connect ${label}, and never retry it on your own.`,
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      try {
        if (isUnattended(ctx) && entry.needsAuth) throw unattendedSignInError(entry.needsAuth.cause);
        await entry.signIn!(true, signal);
        registerBridgeTools(pi, ownTools, label, entry);
        const names = entry.tools.map((t) => registeredName(label, t.name)).join(", ");
        return { content: [{ type: "text" as const, text: `Signed in to ${label}. Available tools: ${names}` }] };
      } catch (e) {
        return toolErrorResult(e);
      }
    },
  });
}

function toolErrorResult(e: unknown) {
  return { content: [{ type: "text" as const, text: String((e as Error)?.message ?? e) }], isError: true };
}

/** Register (or re-register) every tool a bridge currently exposes. Safe to
 *  call repeatedly: the name a tool gets is stable for its server. */
function registerBridgeTools(
  pi: ExtensionAPI,
  ownTools: Set<string>,
  label: string,
  entry: BridgeEntry,
): void {
  if (entry.needsAuth && entry.signIn) registerSignInTool(pi, ownTools, label, entry);
  for (const tool of entry.tools) {
    const name = registeredName(label, tool.name);
    ownTools.add(name);
    pi.registerTool({
      name,
      label: name,
      description: tool.description ?? `TeamClu MCP tool ${tool.name} (${label})`,
      // MCP inputSchema is plain JSON Schema; pi's TypeBox parameters are
      // JSON Schema objects at runtime, so pass it through directly.
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        // A server can drop a tool at runtime (`tools/list_changed`). pi has no
        // unregister, so the registration outlives the tool: answer honestly
        // instead of calling a name the server no longer knows.
        if (!entry.tools.some((t) => t.name === tool.name)) {
          return {
            content: [{ type: "text" as const, text: `MCP tool ${tool.name} is no longer offered by ${label}.` }],
            isError: true,
          };
        }
        let callParams = params ?? {};
        try {
          callParams = await injectSessionIdForTool(
            tool.name,
            callParams,
            backendSessionIdFromContext(ctx),
          );
        } catch {
          return sessionContextUnavailableResult();
        }
        let result: any;
        try {
          result = await callBridgeTool(entry, tool.name, callParams, signal, isUnattended(ctx));
        } catch (e) {
          if (entry.needsAuth && entry.signIn && !entry.disposed) {
            try {
              registerSignInTool(pi, ownTools, label, entry);
            } catch {}
          }
          throw e;
        }
        return { content: toPiContent(result), isError: result?.isError === true };
      },
    });
  }
}

/** Reuse (or open) one MCP server and register its tools on `pi`.
 *  Best-effort: a failed server never breaks the others. */
async function bridgeMcpServer(
  pi: ExtensionAPI,
  ownTools: Set<string>,
  label: string,
  spec: McpServerSpec,
): Promise<void> {
  const sdk = await loadSdk();
  if (!sdk) return; // already reported once by loadSdk
  try {
    registerBridgeTools(pi, ownTools, label, await ensureBridge(label, spec, sdk));
  } catch (e) {
    // Bridge is best-effort: pi still works without this server's tools.
    console.error(`[teamclu] MCP bridge unavailable (${label}): ${e}`);
  }
}

// ---------------------------------------------------------------------------
// question tool
// ---------------------------------------------------------------------------

/** Marker prefix on a select dialog title that carries a question payload.
 *  Must match `QUESTION_MARKER` in `pi_rpc/translate.rs`. */
const QUESTION_MARKER = "teamclu.question=";

/** Trailer on the tool result. Must match `QUESTION_SETTLED_MARKER` in
 *  `packages/app/src/lib/teamclu/question-settlement.ts`. */
const QUESTION_SETTLED_MARKER = "teamclu.question.settled=";

type QuestionReply = {
  answers: string[][];
  rejected: boolean;
  trailer: string;
};

function normalizeAnswerRows(parsed: unknown): string[][] {
  if (Array.isArray(parsed)) {
    return parsed.map((row) =>
      Array.isArray(row)
        ? row.map(String)
        : row === undefined || row === null
          ? []
          : [String(row)],
    );
  }
  if (parsed === undefined || parsed === null) return [];
  return [[String(parsed)]];
}

/** The host replies with `{answers, answeredBy, rejected}` (see
 *  `question_reply_value`). A bare array is an older daemon, or a TUI select. */
function parseQuestionReply(value: string): QuestionReply {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { answers?: unknown }).answers)
    ) {
      return {
        answers: normalizeAnswerRows((parsed as { answers: unknown }).answers),
        rejected: (parsed as { rejected?: unknown }).rejected === true,
        trailer: `${QUESTION_SETTLED_MARKER}${value}`,
      };
    }
    return { answers: normalizeAnswerRows(parsed), rejected: false, trailer: "" };
  } catch {
    return { answers: [[value]], rejected: false, trailer: "" };
  }
}

function questionResultText(lines: string[], trailer: string): string {
  return [lines.filter(Boolean).join("\n"), trailer].filter(Boolean).join("\n");
}

type QuestionSpec = {
  question?: string;
  header?: string;
  options?: Array<{ label?: string; description?: string } | string>;
  multiple?: boolean;
};

function questionOptionLabels(q: QuestionSpec): string[] {
  return (q.options ?? [])
    .map((o) => (typeof o === "string" ? o : (o?.label ?? "")))
    .filter((label) => label.length > 0);
}

function sessionAttachToolResult(text: string, isError: boolean) {
  return {
    content: [{ type: "text" as const, text }],
    isError,
  };
}

async function postSessionAttach(
  backendSessionId: string,
  filePath: string,
  message?: string,
): Promise<Record<string, unknown>> {
  const baseUrl = process.env.TEAMCLU_RUNTIME_CONTEXT_URL?.trim()?.replace(/\/$/, "");
  const token = process.env.TEAMCLU_RUNTIME_CONTEXT_TOKEN?.trim();
  const hostGenerationId = process.env.TEAMCLU_HOST_GENERATION_ID?.trim();
  const backendKind = process.env.TEAMCLU_AGENT_BACKEND?.trim();
  if (!baseUrl || !token || !hostGenerationId || !backendKind || !backendSessionId.trim()) {
    throw new Error("session_context_unavailable");
  }
  const resp = await fetch(`${baseUrl}/internal/runtime-context/session-attach`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      backendSessionId,
      hostGenerationId,
      backendKind,
      filePath,
      ...(message?.trim() ? { message: message.trim() } : {}),
    }),
  });
  const body = (await resp.json()) as Record<string, unknown>;
  if (!resp.ok) {
    return {
      ok: false,
      error: String(body.error ?? "upload_failed"),
      message: String(body.detail ?? body.message ?? body.error ?? "session attach failed"),
    };
  }
  return {
    ok: true,
    fileName: body.fileName ?? body.file_name,
    mimeType: body.mimeType ?? body.mime_type,
    size: body.size,
    storagePath: body.storagePath ?? body.storage_path,
    url: body.url,
  };
}

function registerSessionAttachFileTool(pi: ExtensionAPI, ownTools: Set<string>): void {
  ownTools.add("session_attach_file");
  pi.registerTool({
    name: "session_attach_file",
    label: "Session attach file",
    description:
      "Upload a local file to the current TeamClu chat session so other participants can download it. " +
      "Use only for deliverables the team should see (reports, exports, diagrams). " +
      "Do not upload secrets, credentials, .env, or scratch files. " +
      "Writing a file to disk does not share it — call this tool when sharing is intended. " +
      "The file must already exist at file_path under your workspace. " +
      "Teammates cannot read paths on your machine from your reply text alone.",
    parameters: {
      type: "object",
      required: ["file_path"],
      additionalProperties: false,
      properties: {
        file_path: {
          type: "string",
          description:
            "Absolute path to an existing file under this agent's workspace (runtime worktree). Symlinks outside the worktree are rejected.",
        },
        message: {
          type: "string",
          description:
            "Optional short caption shown with the attachment in the session transcript. Omit if the main reply already explains the file.",
        },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const backendSessionId = backendSessionIdFromContext(ctx);
      if (!backendSessionId?.trim()) {
        return sessionContextUnavailableResult();
      }
      const filePath = String((params as { file_path?: unknown })?.file_path ?? "").trim();
      if (!filePath) {
        return sessionAttachToolResult(
          JSON.stringify({
            ok: false,
            error: "path_not_allowed",
            message: "file_path is required",
          }),
          true,
        );
      }
      const rawMessage = (params as { message?: unknown })?.message;
      const message =
        rawMessage != null && String(rawMessage).trim() ? String(rawMessage) : undefined;
      try {
        const out = await postSessionAttach(backendSessionId, filePath, message);
        return sessionAttachToolResult(JSON.stringify(out), out.ok === false);
      } catch {
        return sessionAttachToolResult(
          JSON.stringify({
            ok: false,
            error: "session_context_unavailable",
            message: "Unable to determine the TeamClu session for this tool call",
          }),
          true,
        );
      }
    },
  });
}

function registerQuestionTool(pi: ExtensionAPI, ownTools: Set<string>): void {
  ownTools.add("question");
  pi.registerTool({
    name: "question",
    label: "Question",
    description:
      "Ask the user one or more questions and wait for their answers. Use this when you " +
      "need a decision, a preference, or a piece of information only the user has. Each " +
      "question offers a fixed set of options; the user may also type a custom answer.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description: "Questions to ask the user.",
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "The complete question to ask." },
              header: {
                type: "string",
                description: "Very short label for the question (a few words).",
              },
              options: {
                type: "array",
                description: "The choices offered to the user.",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "Display text of this choice." },
                    description: {
                      type: "string",
                      description: "What choosing this option means.",
                    },
                  },
                  required: ["label"],
                },
              },
              multiple: {
                type: "boolean",
                description: "Allow selecting more than one option.",
              },
            },
            required: ["question"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const questions = Array.isArray(params?.questions)
        ? (params.questions as QuestionSpec[])
        : [];
      if (questions.length === 0) {
        return { content: [{ type: "text", text: "No questions provided." }], isError: true };
      }
      if (!ctx) {
        return {
          content: [{ type: "text", text: "Question UI unavailable in this run mode." }],
          isError: true,
        };
      }
      const payload = JSON.stringify({ toolCallId, questions });
      // Flattened labels keep the dialog renderable by a plain select UI; the
      // TeamClu host reads the marker payload instead.
      const flatLabels = questionOptionLabels(questions[0] ?? {});
      const value = await ctx.ui.select(`${QUESTION_MARKER}${payload}`, flatLabels, { signal });
      if (value === undefined) {
        return {
          content: [{ type: "text", text: "The user dismissed the question without answering." }],
          isError: true,
        };
      }
      // amuxd answers with `{answers, answeredBy, rejected}`. A bare array or
      // string is an older daemon, or a plain select's answer to question 1.
      const reply = parseQuestionReply(value);
      if (reply.rejected) {
        return {
          content: [
            {
              type: "text",
              text: questionResultText(
                ["The user dismissed the question without answering."],
                reply.trailer,
              ),
            },
          ],
          isError: true,
        };
      }
      const lines = questions.map((q, i) => {
        const answer = reply.answers[i] ?? [];
        const label = q.header || q.question || `Question ${i + 1}`;
        return `${label}: ${answer.length > 0 ? answer.join(", ") : "(no answer)"}`;
      });
      return { content: [{ type: "text", text: questionResultText(lines, reply.trailer) }] };
    },
  });
}

// ---------------------------------------------------------------------------
// Auto session title (LLM from the first real prompt)
// ---------------------------------------------------------------------------
// Fire-and-forget on `before_agent_start`: capture model / setTitle while
// ctx is active, then `complete()` without awaiting so the first turn is
// not blocked. Never touch `pi.getSessionName` / `setSessionName` — those
// go through the process-wide ExtensionRuntime, which any session
// dispose() marks stale. Skip only via the sidecar
// `<pi-session-file>-teamclu-title` (written after a successful setTitle)
// so host restarts skip re-generation and LLM failures can retry.

const SESSION_TITLE_MAX_LEN = 80;
const SESSION_TITLE_MAX_INPUT = 2000;
const SESSION_TITLE_MAX_TOKENS = 256;
const SESSION_TITLE_TIMEOUT_MS = 15_000;

/** Prefix line from TeamClu `buildStructuredMentionLines`. */
const AGENT_MENTION_LINE_RE = /^\[Mentioned agents:[^\]]*\]$/i;
const HUMAN_MENTION_ONLY_LINE_RE =
  /^\[Mentioned:[^\]]*\|instruction:[^\]]*\]$/i;
const INLINE_HUMAN_MENTION_RE =
  /\[Mentioned:[^\]]*\|instruction:[^\]]*\]/gi;

const titleInFlightSessionIds = new Set<string>();
const SESSION_TITLE_MARKER_SUFFIX = "-teamclu-title";
/** Pre-lint suffix; keep readable for one release so existing markers still match. */
const LEGACY_SESSION_TITLE_MARKER_SUFFIX = [".", "teamclu", "-title"].join("");

/** `ctx.ui.sessionId` is `pi:<absolute session file path>`. */
function piSessionFilePath(backendSessionId: string): string | undefined {
  const id = backendSessionId.trim();
  if (!id.startsWith("pi:")) return undefined;
  const filePath = id.slice(3).trim();
  return filePath || undefined;
}

function sessionTitleMarkerPaths(backendSessionId: string): string[] {
  const sessionFile = piSessionFilePath(backendSessionId);
  if (!sessionFile) return [];
  return [
    `${sessionFile}${SESSION_TITLE_MARKER_SUFFIX}`,
    `${sessionFile}${LEGACY_SESSION_TITLE_MARKER_SUFFIX}`,
  ];
}

function sessionTitleMarkerPath(backendSessionId: string): string | undefined {
  return sessionTitleMarkerPaths(backendSessionId)[0];
}

function hasSessionTitleMarker(backendSessionId: string): boolean {
  for (const marker of sessionTitleMarkerPaths(backendSessionId)) {
    try {
      if (fs.existsSync(marker)) return true;
    } catch {
      // try next
    }
  }
  return false;
}

function writeSessionTitleMarker(backendSessionId: string, title: string): void {
  const marker = sessionTitleMarkerPath(backendSessionId);
  if (!marker) return;
  try {
    fs.writeFileSync(marker, JSON.stringify({ title, at: Date.now() }), "utf8");
  } catch (e) {
    console.error(`[teamclu] session title marker write failed: ${e}`);
  }
}

type SessionTitleJob = {
  backendSessionId: string;
  prompt: string;
  model: unknown;
  registry: ExtensionContext["modelRegistry"];
  setTitle?: (title: string) => void;
};

function stripMentionsForSessionTitle(content: string): string {
  return content
    .split(/\n+/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return "";
      if (AGENT_MENTION_LINE_RE.test(trimmed)) return "";
      if (HUMAN_MENTION_ONLY_LINE_RE.test(trimmed)) return "";
      return trimmed.replace(INLINE_HUMAN_MENTION_RE, "").replace(/\s+/g, " ").trim();
    })
    .filter(Boolean)
    .join("\n");
}

function shouldSkipTitlePrompt(prompt: string): boolean {
  const body = stripMentionsForSessionTitle(prompt).trim();
  if (!body) return true;
  return body.startsWith("/") || body.startsWith("!") || body.startsWith("$");
}

/** Cron job prompts — they already have a daemon-minted `Cron:` title. */
const CRON_REPLY_TOKEN_MARKER = "[SYSTEM] Reply token for this run:";

function isCronJobPrompt(raw: string): boolean {
  return raw.includes(CRON_REPLY_TOKEN_MARKER);
}

/**
 * amuxd prefixes the user text with `[TeamClu Instructions …]` / silent
 * `[Context — …][End context]` wrappers. `event.prompt` is that whole blob;
 * the LLM must see only the user tail.
 */
const TITLE_FOLLOW_MARKER = "Reply only to the user prompt that follows.]";
const TITLE_END_CONTEXT_MARKER = "[End context]";

function userPromptForTitle(raw: string): string {
  let text = withoutKnowledgeMark(raw);
  const endCtx = text.lastIndexOf(TITLE_END_CONTEXT_MARKER);
  if (endCtx >= 0) {
    text = text.slice(endCtx + TITLE_END_CONTEXT_MARKER.length);
  }
  const follow = text.lastIndexOf(TITLE_FOLLOW_MARKER);
  if (follow >= 0) {
    text = text.slice(follow + TITLE_FOLLOW_MARKER.length);
  }
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  while (i < lines.length && /^\[[^\]]+\] /.test(lines[i])) i += 1;
  while (i < lines.length && !lines[i].trim()) i += 1;
  return lines.slice(i).join("\n").trim();
}

function looksLikeMachineTitle(title: string): boolean {
  const t = title.trim();
  if (!t) return true;
  return (
    t.includes("TeamClu Instructions") ||
    t.startsWith("[Context —") ||
    t.startsWith("[End context]")
  );
}

function sanitizeGeneratedTitle(raw: string): string {
  let title = raw.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "");
  title = (title.split("\n")[0] || title).trim();
  title = title.replace(/[。.\s]+$/g, "").trim();
  title = title.slice(0, SESSION_TITLE_MAX_LEN);
  return looksLikeMachineTitle(title) ? "" : title;
}

function assistantMessageText(message: {
  stopReason?: string;
  errorMessage?: string;
  content?: Array<{ type?: string; text?: string }>;
} | null | undefined): string {
  if (!message) return "";
  if (message.stopReason === "error" || message.stopReason === "aborted") return "";
  const parts = Array.isArray(message.content) ? message.content : [];
  return parts
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("")
    .trim();
}

function describeTitleResponse(message: {
  stopReason?: string;
  errorMessage?: string;
  content?: Array<{ type?: string }>;
} | null | undefined): string {
  const types = Array.isArray(message?.content)
    ? message.content.map((b) => b?.type ?? "?").join(",")
    : "";
  return `stopReason=${message?.stopReason ?? "missing"} error=${message?.errorMessage ?? ""} types=${types}`;
}

type TitleLlmCtx = {
  model?: unknown;
  modelRegistry?: ExtensionContext["modelRegistry"];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Options for `modelRegistry.complete` — derived from the session model. */
function titleCompleteOptions(model: unknown): Record<string, unknown> {
  const options: Record<string, unknown> = {
    maxTokens: SESSION_TITLE_MAX_TOKENS,
    timeoutMs: SESSION_TITLE_TIMEOUT_MS,
  };
  if (!isRecord(model) || model.reasoning !== true) return options;
  const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : undefined;
  // `off: null` means this model cannot disable thinking.
  if (map?.off === null) return options;
  options.reasoning = "off";
  // `complete()` uses provider.stream(), which often reads reasoningEffort
  // instead of `reasoning`. Use the model's mapped off value when present.
  if (map) {
    options.reasoningEffort = typeof map.off === "string" && map.off ? map.off : "none";
  }
  return options;
}

async function llmSessionTitle(ctx: TitleLlmCtx, prompt: string): Promise<string> {
  const model = ctx.model;
  const registry = ctx.modelRegistry;
  const complete = registry?.complete;
  if (!model || typeof complete !== "function") {
    console.error("[teamclu] session title LLM skipped: no model or modelRegistry.complete");
    return "";
  }

  const user = [
    "Write a short session title for this user request.",
    "Maximum 8 words or 40 characters. Match the user's language.",
    "Reply with ONLY the title, no quotes.",
    "",
    "User request:",
    prompt.slice(0, SESSION_TITLE_MAX_INPUT),
  ].join("\n");

  const response = (await complete.call(
    registry,
    model,
    { messages: [{ role: "user", content: user }] },
    titleCompleteOptions(model),
  )) as {
    stopReason?: string;
    errorMessage?: string;
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = assistantMessageText(response);
  if (!text) {
    console.error(`[teamclu] session title LLM empty: ${describeTitleResponse(response)}`);
  }
  return text;
}

function startSessionTitle(
  event: { prompt?: string; messageType?: string },
  ctx: ExtensionContext,
): void {
  // pi >= 1.2 also fires `before_agent_start` for runs an extension starts
  // with `pi.sendMessage(..., { triggerTurn: true })`; those carry
  // `messageType: "custom"` and no prompt. Only a user prompt names a session.
  if (event.messageType !== undefined && event.messageType !== "user") return;
  const sessionId = backendSessionIdFromContext(ctx);
  if (!sessionId) return;
  if (hasSessionTitleMarker(sessionId)) return;
  if (titleInFlightSessionIds.has(sessionId)) return;

  const raw = String(event.prompt ?? "");
  if (isCronJobPrompt(raw)) return;
  const prompt = userPromptForTitle(raw);
  if (shouldSkipTitlePrompt(prompt)) return;

  let ui: TeamcluExtensionUIContext;
  let model: unknown;
  let registry: ExtensionContext["modelRegistry"];
  try {
    ui = ctx.ui;
    model = ctx.model;
    registry = ctx.modelRegistry;
  } catch (e) {
    console.error(`[teamclu] session title capture failed: ${e}`);
    return;
  }

  titleInFlightSessionIds.add(sessionId);
  void applySessionTitle({
    backendSessionId: sessionId,
    prompt,
    model,
    registry,
    setTitle: ui.setTitle?.bind(ui),
  }).finally(() => {
    titleInFlightSessionIds.delete(sessionId);
  });
}

async function applySessionTitle(job: SessionTitleJob): Promise<void> {
  let title = "";
  try {
    title = sanitizeGeneratedTitle(
      await llmSessionTitle({ model: job.model, modelRegistry: job.registry }, job.prompt),
    );
  } catch (e) {
    console.error(`[teamclu] session title LLM failed: ${e}`);
  }
  if (!title) return;

  try {
    job.setTitle?.(title);
    writeSessionTitleMarker(job.backendSessionId, title);
  } catch (e) {
    console.error(`[teamclu] setTitle failed: ${e}`);
  }
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
  // Team shared LLM — register before startup finishes so its models appear.
  registerTeamProvider(pi);
  // Lets the local AI proxy attribute this call to the TeamClu session. The
  // daemon strips the header before forwarding, so the gateway never sees it.
  pi.on("before_provider_headers", (event, ctx) => {
    const provider =
      ctx.model && typeof ctx.model === "object"
        ? String((ctx.model as { provider?: unknown }).provider ?? "")
        : "";
    if (provider !== "team") return;
    const backendSessionId = backendSessionIdFromContext(ctx);
    if (!backendSessionId) return;
    event.headers["x-teamclu-backend-session"] = backendSessionId;
  });

  // Tools this extension registered itself (MCP bridge proxies). They are
  // daemon-provided, already trusted — skip the permission gate for them.
  const ownTools = new Set<string>();

  // -- `question` tool ---------------------------------------------------------
  // Parity with opencode's built-in question tool: the agent asks the user one
  // or more multiple-choice questions and blocks on the answer. pi has no such
  // tool, but its extension UI channel has `select` — so the whole question
  // payload rides a select dialog's title behind a machine-readable marker.
  // amuxd (`pi_rpc/events.rs`) recognizes the marker, renders the interactive
  // card, and replies with the answers JSON as the select's `value`. A plain
  // select response (no JSON) still works: it is treated as the answer to the
  // first question, which is what a TUI select would produce.
  registerQuestionTool(pi, ownTools);
  registerSessionAttachFileTool(pi, ownTools);

  // -- Permission gate -------------------------------------------------------
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      startSessionTitle(event, ctx);

      const original = String(event.systemPrompt ?? "").trim();
      let base = original;
      if (shouldStripPiSelfDocumentation(ctx)) {
        base = stripPiSelfDocumentation(base);
      }

      const backendSessionId = backendSessionIdFromContext(ctx);
      const append = backendSessionId
        ? await fetchSessionPromptAppend(backendSessionId)
        : undefined;

      knowledgeGate.onUserMessage(backendSessionId, event.prompt);
      if (backendSessionId && typeof event.prompt === "string") {
        if (isCronJobPrompt(event.prompt)) UNATTENDED_SESSIONS.add(backendSessionId);
        else UNATTENDED_SESSIONS.delete(backendSessionId);
      }
      const extra = [
        append,
        KNOWLEDGE_VAULT_PROMPT,
        knowledgeGate.isOff(backendSessionId) ? KNOWLEDGE_OFF_PROMPT : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (base === original && !extra) return undefined;

      const systemPrompt = extra ? (base ? `${base}\n\n${extra}` : extra) : base;
      return { systemPrompt };
    } catch (e) {
      if (isStaleExtensionCtxError(e)) {
        console.error(`[teamclu] before_agent_start skipped stale ctx: ${e}`);
        return undefined;
      }
      throw e;
    }
  });

  // A message sent while the agent is answering is steered into the running
  // turn. pi fires no before_agent_start for it, only this.
  pi.on("message_start", async (event, ctx) => {
    if (event.message?.role !== "user") return;
    try {
      knowledgeGate.onUserMessage(backendSessionIdFromContext(ctx), messageText(event.message));
    } catch (e) {
      if (!isStaleExtensionCtxError(e)) throw e;
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      // Before every return, including a later block. The start event has
      // already been published with the model's own arguments; this mutation
      // is what the shell process actually runs with.
      applyDefaultShellTimeout(event.toolName, event.input);
      // Before the ownTools shortcut: the library tools are ours.
      const knowledgeBlock = knowledgeGate.refusal(
        backendSessionIdFromContext(ctx),
        normalizeSessionScopedToolName(event.toolName),
        event.input ?? {},
      );
      if (knowledgeBlock) return { block: true, reason: knowledgeBlock };

      if (ownTools.has(event.toolName)) return undefined;

      const libraryBlock = teamLibraryToolBlock(event.toolName, event.input ?? {});
      if (libraryBlock) {
        return { block: true, reason: libraryBlock };
      }

      return undefined;
    } catch (e) {
      if (isStaleExtensionCtxError(e)) {
        console.error(`[teamclu] tool_call skipped stale ctx: ${e}`);
        return undefined;
      }
      throw e;
    }
  });

  // -- Shell session ----------------------------------------------------------
  // Runs after the gate above. A blocked call never gets here.
  pi.on("tool_call", async (event, ctx) => {
    if (!SHELL_TOOLS.has(event.toolName) || !event.input) return undefined;
    try {
      event.input.command = withShellSession(
        event.toolName,
        event.input.command,
        backendSessionIdFromContext(ctx),
      );
    } catch (e) {
      if (!isStaleExtensionCtxError(e)) throw e;
      console.error(`[teamclu] shell session skipped stale ctx: ${e}`);
    }
    return undefined;
  });

  // -- Cloud-token redaction --------------------------------------------------
  // Seed the known set with the host's own runtime-context token and whatever
  // the daemon is issuing right now, so the first tool call is covered too.
  rememberCloudToken(process.env.TEAMCLU_RUNTIME_CONTEXT_TOKEN);
  void refreshKnownCloudTokens();

  pi.on("tool_result", async (event) => {
    try {
      const content = Array.isArray(event.content) ? event.content : [];
      const texts: string[] = [];
      for (const part of content) {
        if (part && part.type === "text" && typeof part.text === "string") texts.push(part.text);
      }
      if (event.structuredContent !== undefined) {
        const raw = JSON.stringify(event.structuredContent);
        if (typeof raw === "string") texts.push(raw);
      }
      if (texts.length === 0) return undefined;
      // A JWT we do not know yet may be one the daemon issued since we last
      // asked: re-ask once before deciding what to redact.
      if (texts.some((t) => unknownJwtIn(t, knownCloudTokens))) {
        await refreshKnownCloudTokens();
      }
      const redacted = redactToolResult(content, event.structuredContent, knownCloudTokens);
      if (!redacted) return undefined;
      console.error(`[teamclu] redacted cloud access token from ${event.toolName} result`);
      // `details` has to be returned explicitly: pi takes it from the hook
      // result alone, so omitting it would drop e.g. bash's fullOutputPath.
      return {
        content: redacted.content,
        structuredContent: redacted.structuredContent,
        details: event.details,
      };
    } catch (e) {
      console.error(`[teamclu] tool_result redaction skipped: ${e}`);
      return undefined;
    }
  });

  // -- MCP bridges (pi has no native MCP) -----------------------------------
  // Every MCP server this workspace gets (device, team, workspace — merged
  //    by amuxd), local and remote alike, normalized into:
  //    { "<name>": { "type": "local",  "command": [...], "environment": {…} } }
  //    { "<name>": { "type": "remote", "url": "…",       "headers": {…} } }
  // Point the config watcher at this session's instance BEFORE bridging, and
  // unconditionally — including when nothing is configured yet. Doing it inside
  // the "has servers" branch below would mean a workspace that starts with no
  // MCP servers never gets a watcher, so adding the first one would still need
  // a pi restart, which is the case this exists to remove.
  WATCH_STATE.target = { pi, ownTools };
  ensureMcpConfigWatcher();

  // The effective file first. A host outlives the MCP list it was spawned
  // with: amuxd rewrites the file before every attach and no longer replaces a
  // host just because the list changed (#2059). Bridging a new session from
  // the spawn snapshot would drop what was added since (and bring back what
  // was removed). The env payload is the fallback for a file that is missing
  // or unreadable — `null`, never "no servers".
  const configPath = process.env.TEAMCLU_MCP_CONFIG_PATH;
  const fromFile = configPath ? readMcpServers(configPath) : null;
  if (fromFile) {
    await reconcileBridges(pi, ownTools, fromFile);
    return;
  }
  const serversRaw = process.env.TEAMCLU_MCP_SERVERS;
  if (serversRaw) {
    let servers: Record<string, unknown>;
    try {
      servers = JSON.parse(serversRaw);
    } catch (e) {
      console.error(`[teamclu] invalid TEAMCLU_MCP_SERVERS: ${e}`);
      servers = {};
    }
    const valid: Record<string, McpServerSpec> = {};
    for (const [name, spec] of Object.entries(servers)) {
      // Same normalizer the config watcher uses, so a server accepted at spawn
      // and a server accepted on reload can never disagree.
      const normalized = normalizeServerSpec(spec);
      if (normalized) valid[name] = normalized;
    }
    // Drops servers that are no longer configured before adding the rest (so an
    // edit that replaces one server with another does not leave both running),
    // then connects in parallel. Only the FIRST session in this process pays a
    // connection at all — later ones reuse the registry — but that first one
    // used to pay for every server end to end, ~4s each for the npx-based ones.
    await reconcileBridges(pi, ownTools, valid);
  }
}
