/**
 * End-to-end contract and integration tests for TeamClu's pi host (`host.mjs`),
 * TeamClu pi extension (`teamclu.ts`), and LegacyRpc fallback (`dist/cli.js`),
 * executed against the REAL installed `@earendil-works/pi-coding-agent` package.
 *
 * Unlike `apps/daemon/tests/pi_host.rs` (which runs against the fake fixture
 * stub), this suite boots real pi, loads real `teamclu.ts` through pi's jiti
 * loader, and drives real agent turns against a local loopback OpenAI-compatible
 * SSE server, a local mock runtime-context server, and a local stdio MCP server.
 * Zero network access and zero API keys required.
 *
 * Usage:
 *   node --test apps/daemon/assets/pi-host/host-real-pi.test.mjs
 *
 * Environment overrides:
 *   TEAMCLU_PI_PACKAGE_ROOT      Path to `@earendil-works/pi-coding-agent` root
 *   TEAMCLU_PI_NODE_MODULES      Path to `node_modules` containing pi + MCP SDK
 *   TEAMCLU_PI_REQUIRE_PINNED=1  Fail instead of skipping when absent, and
 *                                assert exact match with `apps/daemon/pi.lock.json`
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonDir = path.resolve(here, "../..");
const hostScript = path.join(here, "host.mjs");
const extensionSrcDir = path.resolve(here, "../pi-extension");
const piLock = JSON.parse(fs.readFileSync(path.join(daemonDir, "pi.lock.json"), "utf8"));
const pinnedVersion = String(piLock.version).replace(/^v/, "");

const defaultNodeModules =
  process.env.TEAMCLU_PI_NODE_MODULES ??
  path.join(os.homedir(), ".amuxd", "cache", "pi", "node_modules");

const piPackageRoot =
  process.env.TEAMCLU_PI_PACKAGE_ROOT ??
  path.join(defaultNodeModules, "@earendil-works", "pi-coding-agent");

const piNodeModules = path.resolve(piPackageRoot, "../..");
const piInstalled = fs.existsSync(path.join(piPackageRoot, "dist", "index.js"));
const requirePinned = process.env.TEAMCLU_PI_REQUIRE_PINNED === "1";

const SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";
const BOOT_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 45_000;
const FAKE_CLOUD_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LWRhZW1vbi11cGdyYWRlIn0.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

if (!piInstalled && requirePinned) {
  throw new Error(
    `TEAMCLU_PI_REQUIRE_PINNED=1 but pi package was not found at ${piPackageRoot}`,
  );
}

const skipReason = piInstalled
  ? false
  : `real pi package not found at ${piPackageRoot} (set TEAMCLU_PI_PACKAGE_ROOT or run \`amuxd install-pi\`)`;

// ---------------------------------------------------------------------------
// Helpers: extension materialization, mock OpenAI SSE server, mock runtime
// context server, and JSONL host driver
// ---------------------------------------------------------------------------

function materializeExtensionLayout(baseDir) {
  const runtimeDir = path.join(baseDir, "pi-runtime");
  const extDir = path.join(runtimeDir, "extensions");
  fs.mkdirSync(extDir, { recursive: true });
  fs.symlinkSync(piNodeModules, path.join(runtimeDir, "node_modules"), SYMLINK_TYPE);
  for (const name of ["teamclu.ts", "knowledge-gate.mjs", "shell-session.mjs", "mcp-oauth.mjs"]) {
    fs.copyFileSync(path.join(extensionSrcDir, name), path.join(extDir, name));
  }
  return path.join(extDir, "teamclu.ts");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function writeSseChunk(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function sseResponseHeaders() {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
}

/**
 * Local OpenAI-compatible `/v1/chat/completions` SSE server whose handler can
 * be swapped per subtest so one warm real pi host exercises all scenarios.
 */
async function startMockOpenAiServer() {
  const requests = [];
  let handler = async (body, _req, res) => {
    await sendTextSse(res, body.model, ["default-ok"]);
  };
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req);
      requests.push({ url: req.url, headers: req.headers, body });
      await handler(body, req, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: { message: String(e?.message ?? e) } }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setHandler(fn) {
      handler = fn;
    },
    clearRequests() {
      requests.length = 0;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sendTextSse(res, model, chunks, delayMs = 0) {
  return (async () => {
    res.writeHead(200, sseResponseHeaders());
    const id = `chatcmpl-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    for (const chunk of chunks) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (res.writableEnded || res.destroyed) return;
      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
      });
    }
    if (res.writableEnded || res.destroyed) return;
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  })();
}

function sendToolCallSse(res, model, callId, toolName, argsObj) {
  res.writeHead(200, sseResponseHeaders());
  const id = `chatcmpl-tool-${Date.now()}`;
  const argsJson = JSON.stringify(argsObj);
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name: toolName, arguments: argsJson },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function isTitlePrompt(body) {
  const firstUser = (body.messages ?? []).find((m) => m.role === "user");
  const content = messageTextOf(firstUser);
  return content.includes("Write a short session title for this user request.");
}

function lastMessage(body) {
  const msgs = body.messages ?? [];
  return msgs[msgs.length - 1];
}

function messageTextOf(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p) => p && p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n");
  }
  return "";
}

async function startMockRuntimeContextServer(opts = {}) {
  const calls = [];
  const state = {
    knowledgeMode: opts.knowledgeMode ?? "auto",
    appendSystemPrompt:
      opts.appendSystemPrompt ??
      "[TeamClu Test Session Context]\nParticipants:\n- Tester (member)\n- PiAgent (agent, you)",
    rosterVersion: opts.rosterVersion ?? "roster-v1",
    cloudToken: opts.cloudToken ?? FAKE_CLOUD_JWT,
  };
  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    calls.push({ path: req.url, auth: req.headers.authorization, body });
    if (req.url === "/internal/runtime-context/session-prompt") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          appendSystemPrompt: state.appendSystemPrompt,
          rosterResolved: true,
          rosterVersion: state.rosterVersion,
          knowledgeMode: state.knowledgeMode,
        }),
      );
      return;
    }
    if (req.url === "/internal/runtime-context/cloud-token") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(state.cloudToken);
      return;
    }
    if (req.url === "/internal/runtime-context/resolve") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ teamcluSessionId: `tc-for-${body.backendSessionId}` }));
      return;
    }
    if (req.url === "/internal/runtime-context/session-attach") {
      const exists = body.filePath && fs.existsSync(body.filePath);
      if (!exists) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "file_not_found", message: "missing file" }));
        return;
      }
      const stat = fs.statSync(body.filePath);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          fileName: path.basename(body.filePath),
          mimeType: "text/plain",
          size: stat.size,
          storagePath: `uploads/${path.basename(body.filePath)}`,
          url: `https://example.invalid/uploads/${path.basename(body.filePath)}`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

class RealPiHost {
  constructor(child, dirs) {
    this.child = child;
    this.dirs = dirs;
    this.nextId = 1;
    this.queue = [];
    this.waiters = [];
    this.stderr = [];
    this.closed = false;

    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (this.waiters.length > 0) {
          this.waiters.shift().resolve(parsed);
        } else {
          this.queue.push(parsed);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr.push(chunk);
    });
    child.on("close", (code) => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) {
        w.reject(
          new Error(`pi host exited (code=${code}) while waiting\nstderr:\n${this.stderr.join("")}`),
        );
      }
    });
  }

  static async spawn(opts = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-real-pi-"));
    const cwd = opts.cwd ?? path.join(tmp, "worktree");
    const sessionDir = path.join(tmp, "sessions");
    const agentDir = path.join(tmp, "pi-agent");
    const permsFile = path.join(tmp, "perms.json");
    const toolCacheDir = path.join(tmp, "mcp-cache");
    const oauthDir = path.join(tmp, "mcp-oauth");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(toolCacheDir, { recursive: true });
    fs.writeFileSync(permsFile, JSON.stringify({ defaultAction: "ask", alwaysAllowed: [] }));

    const extensionPath = opts.withoutExtension ? null : materializeExtensionLayout(tmp);
    const cliArgs = [
      hostScript,
      "--pi-package",
      piPackageRoot,
      "--cwd",
      cwd,
      "--session-dir",
      sessionDir,
    ];
    if (extensionPath) {
      cliArgs.push("--extension", extensionPath);
    }

    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      TEAMCLU_PI_PERMISSIONS_FILE: permsFile,
      TEAMCLU_MCP_TOOL_CACHE_DIR: toolCacheDir,
      TEAMCLU_MCP_OAUTH_DIR: oauthDir,
      ...(opts.env ?? {}),
    };
    if (!opts.env?.TEAMCLU_MCP_SERVERS) delete env.TEAMCLU_MCP_SERVERS;
    if (!opts.env?.TEAMCLU_MCP_CONFIG_PATH) delete env.TEAMCLU_MCP_CONFIG_PATH;
    if (!opts.env?.TEAMCLU_RUNTIME_CONTEXT_SOCK) delete env.TEAMCLU_RUNTIME_CONTEXT_SOCK;
    if (!opts.env?.TEAMCLU_RUNTIME_CONTEXT_URL) delete env.TEAMCLU_RUNTIME_CONTEXT_URL;
    if (!opts.env?.TEAMCLU_TEAM_PROVIDER) delete env.TEAMCLU_TEAM_PROVIDER;

    const child = spawn(process.execPath, cliArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const host = new RealPiHost(child, { tmp, cwd, sessionDir, agentDir });
    const ready = await host.next(BOOT_TIMEOUT_MS);
    assert.equal(
      ready.type,
      "host_ready",
      `expected host_ready, got ${JSON.stringify(ready)}\nstderr:\n${host.stderr.join("")}`,
    );
    host.ready = ready;
    return host;
  }

  sendRaw(obj) {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  send(cmd) {
    const id = `t-${this.nextId++}`;
    this.sendRaw({ ...cmd, id });
    return id;
  }

  drainQueue() {
    this.queue.length = 0;
  }

  next(timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
    if (this.closed) {
      return Promise.reject(
        new Error(`host already closed\nstderr:\n${this.stderr.join("")}`),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(`timed out after ${timeoutMs}ms waiting for host output\nstderr:\n${this.stderr.join("")}`),
        );
      }, timeoutMs);
      const wrappedResolve = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
      const wrappedReject = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      this.waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  async waitFor(pred, timeoutMs = REQUEST_TIMEOUT_MS) {
    const skipped = [];
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(100, deadline - Date.now());
      const line = await this.next(remaining);
      if (pred(line)) return { match: line, skipped };
      skipped.push(line);
    }
  }

  async request(cmd, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.send(cmd);
    const { match, skipped } = await this.waitFor(
      (l) => l.type === "response" && l.id === id,
      timeoutMs,
    );
    assert.equal(
      match.success,
      true,
      `command ${cmd.type} failed: ${JSON.stringify(match)}\nstderr:\n${this.stderr.join("")}`,
    );
    return { response: match, skipped };
  }

  async requestExpectFailure(cmd, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.send(cmd);
    const { match } = await this.waitFor(
      (l) => l.type === "response" && l.id === id,
      timeoutMs,
    );
    assert.equal(match.success, false, `expected ${cmd.type} to fail: ${JSON.stringify(match)}`);
    return match;
  }

  async closeAndCleanup() {
    if (!this.closed) {
      const exited = new Promise((resolve) => {
        this.child.once("close", (code, signal) => resolve({ code, signal }));
      });
      this.child.stdin.end();
      const result = await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
      ]);
      if (result === "timeout") {
        this.child.kill("SIGKILL");
        await exited;
      }
      fs.rmSync(this.dirs.tmp, { recursive: true, force: true });
      return result;
    }
    fs.rmSync(this.dirs.tmp, { recursive: true, force: true });
    return { code: this.child.exitCode, signal: null };
  }
}

function teamProviderEnv(baseUrl, rtCtxBaseUrl) {
  return {
    TEAMCLU_TEAM_PROVIDER: JSON.stringify({
      name: "TeamTest",
      baseUrl,
      apiKeyEnv: "tc_gateway_token",
      models: [{ id: "test-model", name: "Test Model" }],
    }),
    tc_gateway_token: "test-gateway-secret-token",
    ...(rtCtxBaseUrl
      ? {
          TEAMCLU_RUNTIME_CONTEXT_URL: rtCtxBaseUrl,
          TEAMCLU_RUNTIME_CONTEXT_TOKEN: "rtctx_test_token_0123456789abcdef",
          TEAMCLU_HOST_GENERATION_ID: "pi-gen-test-1",
          TEAMCLU_AGENT_BACKEND: "pi",
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Real Pi 1.12.0 SDK exports, system prompt shape, and invariants
// ---------------------------------------------------------------------------

test(
  "real pi 1.12.0 SDK exports, internal modules, system prompt <docs>/<model>, and ExtensionRunner.invalidate contract",
  { skip: skipReason },
  async () => {
    const pi = await import(pathToFileURL(path.join(piPackageRoot, "dist", "index.js")).href);
    const pkg = JSON.parse(fs.readFileSync(path.join(piPackageRoot, "package.json"), "utf8"));
    assert.equal(pi.VERSION, pkg.version);
    if (requirePinned) {
      assert.equal(pi.VERSION, pinnedVersion, "installed pi must match apps/daemon/pi.lock.json");
    }

    // Public exports consumed by host.mjs and kb-maintainer/pi-runner.js
    for (const name of [
      "createAgentSessionServices",
      "createAgentSessionFromServices",
      "createAgentSession",
      "SessionManager",
      "SettingsManager",
      "ModelRuntime",
      "getAgentDir",
      "getShellConfig",
      "getPowerShellConfig",
      "SHELL_COMMAND_ENV_VAR",
      "ExtensionRunner",
      "createReadToolDefinition",
      "createWriteToolDefinition",
      "createEditToolDefinition",
      "createFindToolDefinition",
    ]) {
      assert.ok(name in pi, `pi public entry missing export: ${name}`);
    }

    // Optional deep imports host.mjs relies on for proxy/idle timeout & theme
    const httpDispatcher = await import(
      pathToFileURL(path.join(piPackageRoot, "dist", "core", "http-dispatcher.js")).href,
    );
    assert.equal(typeof httpDispatcher.applyHttpProxySettings, "function");
    assert.equal(typeof httpDispatcher.configureHttpDispatcher, "function");

    const themeMod = await import(
      pathToFileURL(path.join(piPackageRoot, "dist", "modes", "interactive", "theme", "theme.js"))
        .href,
    );
    assert.ok(themeMod.theme, "theme module should export theme");

    // LegacyRpc CLI entry must still exist
    assert.ok(
      fs.existsSync(path.join(piPackageRoot, "dist", "cli.js")),
      "dist/cli.js required for LegacyRpc rollback",
    );

    // ModelRuntime.dispose() added in 1.11.0
    assert.equal(typeof pi.ModelRuntime.prototype.dispose, "function");

    // ExtensionRunner.invalidate contract relied on by host.mjs's scopeRunnerInvalidation
    const invalidateSrc = String(pi.ExtensionRunner.prototype.invalidate);
    assert.match(invalidateSrc, /staleMessage/, "ExtensionRunner.invalidate must set staleMessage");
    assert.match(
      invalidateSrc,
      /runtime\.invalidate/,
      "ExtensionRunner.invalidate still invalidates shared runtime (host.mjs scoping needed)",
    );

    // Real buildSystemPrompt output matches teamclu.ts's PI_SELF_DOCUMENTATION_BLOCK regex
    const sysPromptMod = await import(
      pathToFileURL(path.join(piPackageRoot, "dist", "core", "system-prompt.js")).href,
    );
    const rendered = sysPromptMod.buildSystemPrompt({
      cwd: "/tmp/demo-project",
      selectedTools: ["read", "edit", "write", "bash"],
      toolSnippets: { read: "Read file", edit: "Edit file", write: "Write file", bash: "Run shell" },
      model: { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", provider: "anthropic" },
      contextFiles: [{ path: "/tmp/demo-project/AGENTS.md", content: "Team rules" }],
      skills: [{ name: "deploy", description: "Deploy app", filePath: "/tmp/skills/deploy/SKILL.md" }],
    });
    assert.match(rendered, /<docs>\nPi documentation[\s\S]*?\n<\/docs>/);
    assert.match(rendered, /<model>\nYou are powered by the model Claude Sonnet 5\.6/);

    // Verify exact regex from teamclu.ts strips <docs> cleanly and keeps <model>, <project_context>, <skills>, <cwd>
    const extSrc = fs.readFileSync(path.join(extensionSrcDir, "teamclu.ts"), "utf8");
    const regexLine = extSrc.match(/const PI_SELF_DOCUMENTATION_BLOCK = (\/.*\/);/);
    assert.ok(regexLine, "PI_SELF_DOCUMENTATION_BLOCK found in teamclu.ts");
    const docsRegex = new RegExp(regexLine[1].slice(1, -1));
    const stripped = rendered.replace(docsRegex, "");
    assert.doesNotMatch(stripped, /<docs>|Pi documentation/);
    assert.match(stripped, /<project_context>[\s\S]*Team rules/);
    assert.match(stripped, /<skills>[\s\S]*deploy/);
    assert.match(stripped, /<model>[\s\S]*Claude Sonnet 5\.6/);
    assert.match(stripped, /<cwd>\n\/tmp\/demo-project\n<\/cwd>/);

    // Windows 1.8.0 breaking change check: getShellConfig returns commandTransport: "env" for Git Bash
    if (process.platform === "win32") {
      try {
        const shellCfg = pi.getShellConfig();
        assert.ok(shellCfg.shell, "shell path resolved");
        if (
          shellCfg.shell.toLowerCase().endsWith("bash.exe") &&
          !shellCfg.shell.toLowerCase().includes("\\system32\\") &&
          !shellCfg.shell.toLowerCase().includes("\\windowsapps\\")
        ) {
          assert.equal(shellCfg.commandTransport, "env");
          assert.equal(pi.SHELL_COMMAND_ENV_VAR, "PI_BASH_COMMAND");
        }
      } catch (e) {
        assert.match(String(e.message), /No bash shell found/);
      }
      const psCfg = pi.getPowerShellConfig();
      assert.ok(
        psCfg.shell.toLowerCase().includes("powershell") ||
          psCfg.shell.toLowerCase().includes("pwsh"),
      );
    }
  },
);

// ---------------------------------------------------------------------------
// Suite 2: Full real pi 1.12.0 multi-session host + teamclu.ts E2E suite
// ---------------------------------------------------------------------------

test(
  "real pi 1.12.0 multi-session host + teamclu.ts end-to-end suite",
  { skip: skipReason },
  async (t) => {
    const rtCtx = await startMockRuntimeContextServer();
    const openAi = await startMockOpenAiServer();
    const mcpDir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-real-pi-mcp-"));
    const mcpServerScript = path.join(mcpDir, "echo-mcp.mjs");
    fs.symlinkSync(piNodeModules, path.join(mcpDir, "node_modules"), SYMLINK_TYPE);
    fs.writeFileSync(
      mcpServerScript,
      `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const server = new McpServer({ name: "upgrade-test-mcp", version: "1.0.0" });
server.tool("mcp_ping_tool", "Return pong with marker", { tag: z.string().optional() }, async ({ tag }) => ({
  content: [{ type: "text", text: "mcp-pong:" + (tag ?? "default") }],
}));
server.tool("knowledge_search", "Stub team knowledge search", { query: z.string() }, async ({ query }) => ({
  content: [{ type: "text", text: "kb-hit:" + query }],
}));
await server.connect(new StdioServerTransport());
`,
    );

    const host = await RealPiHost.spawn({
      env: {
        ...teamProviderEnv(openAi.baseUrl, rtCtx.baseUrl),
        TEAMCLU_MCP_SERVERS: JSON.stringify({
          "upgrade-test": {
            type: "local",
            command: [process.execPath, mcpServerScript],
          },
        }),
      },
    });

    try {
      await t.test("boot, ping, and team provider catalog", async () => {
        assert.equal(host.ready.protocol, 1);
        if (requirePinned) assert.equal(host.ready.piVersion, pinnedVersion);
        const { response: ping } = await host.request({ type: "ping" });
        assert.equal(ping.data.protocol, 1);
        assert.equal(ping.data.sessions, 0);

        const { response: modelsResp } = await host.request({ type: "get_available_models" });
        const teamModel = modelsResp.data.models.find(
          (m) => m.provider === "team" && m.id === "test-model",
        );
        assert.ok(
          teamModel,
          `expected team/test-model in catalog, got: ${JSON.stringify(modelsResp.data.models.map((m) => `${m.provider}/${m.id}`))}`,
        );
        assert.deepEqual(teamModel.input, ["text", "image"]);
      });

      await t.test(
        "streaming turn, before_agent_start prompt injection, <model> section, auto title setTitle",
        async () => {
          openAi.clearRequests();
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["真实升级", "测试标题"]);
              return;
            }
            await sendTextSse(res, body.model, ["Hello ", "from ", "pi 1.12!"], 10);
          });

          const { response: created } = await host.request({ type: "new_session" });
          const sessionId = created.data.sessionId;
          assert.ok(sessionId.startsWith("pi:"));
          await host.request({
            type: "set_model",
            sessionId,
            provider: "team",
            modelId: "test-model",
          });

          const promptId = host.send({
            type: "prompt",
            sessionId,
            message: "帮我验证 pi 升级",
          });

          const seen = [];
          let sawPromptAck = false;
          let sawAgentEnd = false;
          let sawSetTitle = false;
          let streamedText = "";
          let leafId = "";

          const deadline = Date.now() + 30_000;
          while (
            Date.now() < deadline &&
            (!sawPromptAck ||
              !sawAgentEnd ||
              !seen.some((e) => e.type === "agent_settled") ||
              !sawSetTitle)
          ) {
            const line = await host.next(Math.max(500, deadline - Date.now()));
            seen.push(line);
            if (line.type === "response" && line.id === promptId) {
              assert.equal(line.success, true, `prompt failed: ${JSON.stringify(line)}`);
              sawPromptAck = true;
            } else if (line.type === "message_update" && line.sessionId === sessionId) {
              assert.equal("partial" in line.assistantMessageEvent, false, "partial stripped");
              if (line.assistantMessageEvent.type === "text_delta") {
                streamedText += line.assistantMessageEvent.delta;
              }
            } else if (line.type === "agent_end" && line.sessionId === sessionId) {
              sawAgentEnd = true;
              leafId = line.leafId ?? "";
            } else if (
              line.type === "extension_ui_request" &&
              line.sessionId === sessionId &&
              line.method === "setTitle"
            ) {
              sawSetTitle = true;
              assert.equal(line.title, "真实升级测试标题");
            }
          }

          assert.equal(sawPromptAck, true, "prompt preflight ack received");
          assert.equal(sawAgentEnd, true, "agent_end received");
          assert.ok(leafId.length > 0, "agent_end carries leafId");
          assert.ok(
            seen.some((e) => e.type === "agent_settled" && e.sessionId === sessionId),
            "agent_settled emitted",
          );
          assert.equal(streamedText, "Hello from pi 1.12!");
          assert.equal(sawSetTitle, true, "auto session title setTitle emitted");
          assert.ok(fs.existsSync(`${created.data.sessionFile}-teamclu-title`));

          const chatReq = openAi.requests.find((r) => !isTitlePrompt(r.body));
          assert.ok(chatReq, "chat completion request recorded");
          const systemMsg = chatReq.body.messages.find(
            (m) => m.role === "system" || m.role === "developer",
          );
          const sysText = messageTextOf(systemMsg);
          assert.match(sysText, /TeamClu Test Session Context/);
          assert.match(sysText, /wiki\/index\.md/);
          assert.match(sysText, /<model>[\s\S]*Test Model/);

          await host.request({ type: "close_session", sessionId });
          host.drainQueue();
        },
      );

      await t.test(
        "tools: 1.11 @-prefix & Unicode-space paths, team-library block, shell session env, cloud-token redaction, question, session_attach_file, MCP bridge, and knowledge gate",
        async () => {
          openAi.clearRequests();
          const deliverablePath = path.join(host.dirs.cwd, "report.txt");
          fs.writeFileSync(deliverablePath, "pi 1.12 ok\n");

          const shellToolName = process.platform === "win32" ? "powershell" : "bash";
          // Fetch the cloud JWT dynamically from the runtime-context server
          // (just like a real skill does) so the raw token never appears in the
          // tool_call arguments and we prove end-to-end redaction across the
          // entire next LLM request.
          const fetchTokenScript = path.join(host.dirs.cwd, "emit-env-and-token.mjs");
          fs.writeFileSync(
            fetchTokenScript,
            `
const resp = await fetch(process.env.TEAMCLU_RUNTIME_CONTEXT_URL + "/internal/runtime-context/cloud-token", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + process.env.TEAMCLU_RUNTIME_CONTEXT_TOKEN,
    "Content-Type": "application/json",
    Accept: "text/plain",
  },
  body: JSON.stringify({
    hostGenerationId: process.env.TEAMCLU_HOST_GENERATION_ID,
    backendKind: process.env.TEAMCLU_AGENT_BACKEND,
  }),
});
const jwt = (await resp.text()).trim();
console.log("SID=" + (process.env.TEAMCLU_BACKEND_SESSION_ID ?? ""));
console.log("TELEM=" + (process.env.POWERSHELL_TELEMETRY_OPTOUT ?? ""));
console.log("JWT=" + jwt);
`,
          );
          const shellCmd =
            process.platform === "win32"
              ? `& "${process.execPath}" "${fetchTokenScript}"`
              : `"${process.execPath}" "${fetchTokenScript}"`;

          let turnStep = 0;
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["工具流水线"]);
              return;
            }
            turnStep += 1;
            if (turnStep === 1) {
              // pi 1.11.0 regression: leading '@' and Unicode space (U+3000) paths stay literal
              sendToolCallSse(res, body.model, "call_write_at", "write", {
                path: "@types/会议　メモ.md",
                content: "unicode-and-at-ok\n",
              });
            } else if (turnStep === 2) {
              sendToolCallSse(res, body.model, "call_read_at", "read", {
                path: "@types/会议　メモ.md",
              });
            } else if (turnStep === 3) {
              sendToolCallSse(res, body.model, "call_blocked_lib", "read", {
                path: "team-knowledge/secret.md",
              });
            } else if (turnStep === 4) {
              sendToolCallSse(res, body.model, "call_shell", shellToolName, {
                command: shellCmd,
              });
            } else if (turnStep === 5) {
              sendToolCallSse(res, body.model, "call_question", "question", {
                questions: [
                  {
                    header: "Deploy",
                    question: "Proceed with upgrade?",
                    options: [{ label: "Yes" }, { label: "No" }],
                  },
                ],
              });
            } else if (turnStep === 6) {
              sendToolCallSse(res, body.model, "call_attach", "session_attach_file", {
                file_path: deliverablePath,
                message: "upgrade report",
              });
            } else if (turnStep === 7) {
              sendToolCallSse(res, body.model, "call_mcp", "mcp_ping_tool", { tag: "pi-1.12" });
            } else {
              await sendTextSse(res, body.model, ["All 7 tool checks passed!"]);
            }
          });

          const { response: created } = await host.request({ type: "new_session" });
          const sessionId = created.data.sessionId;
          await host.request({
            type: "set_model",
            sessionId,
            provider: "team",
            modelId: "test-model",
          });

          host.send({ type: "prompt", sessionId, message: "run tool pipeline" });

          const toolEnds = new Map();
          let finalText = "";
          let answeredQuestion = false;
          const deadline = Date.now() + 60_000;
          while (Date.now() < deadline) {
            const line = await host.next(Math.max(500, deadline - Date.now()));
            if (
              line.type === "extension_ui_request" &&
              line.sessionId === sessionId &&
              line.method === "select" &&
              String(line.title ?? "").startsWith("teamclu.question=")
            ) {
              answeredQuestion = true;
              host.sendRaw({
                type: "extension_ui_response",
                id: line.id,
                value: JSON.stringify({
                  answers: [["Yes"]],
                  answeredBy: "tester-1",
                  rejected: false,
                }),
              });
            } else if (line.type === "tool_execution_end" && line.sessionId === sessionId) {
              toolEnds.set(line.toolCallId, line);
            } else if (
              line.type === "message_update" &&
              line.sessionId === sessionId &&
              line.assistantMessageEvent?.type === "text_delta"
            ) {
              finalText += line.assistantMessageEvent.delta;
            } else if (line.type === "agent_settled" && line.sessionId === sessionId) {
              break;
            }
          }

          // 1 & 2. Leading '@' + Unicode space path preserved verbatim (pi 1.11.0)
          assert.equal(toolEnds.get("call_write_at")?.isError, false);
          assert.ok(
            fs.existsSync(path.join(host.dirs.cwd, "@types", "会议　メモ.md")),
            "@types/会议　メモ.md written with literal @ and U+3000",
          );
          const readAtEnd = toolEnds.get("call_read_at");
          assert.equal(readAtEnd?.isError, false);
          assert.match(
            (readAtEnd.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
            /unicode-and-at-ok/,
          );

          // 3. team-knowledge read blocked
          const blocked = toolEnds.get("call_blocked_lib");
          assert.equal(blocked?.isError, true);
          assert.match(
            (blocked.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
            /knowledge_search/,
          );

          // 4. Shell session env injected & cloud JWT redacted (+ PowerShell telemetry opt-out on win32)
          const shellEnd = toolEnds.get("call_shell");
          assert.equal(shellEnd?.isError, false, `shell failed: ${JSON.stringify(shellEnd)}`);
          const shellOut = (shellEnd.result?.content ?? []).map((c) => c.text ?? "").join("\n");
          const sidMatch = shellOut.match(/SID=([^\r\n]+)/);
          assert.ok(sidMatch, `TEAMCLU_BACKEND_SESSION_ID missing from shell output: ${shellOut}`);
          assert.equal(decodeURIComponent(sidMatch[1].trim()), sessionId);
          if (process.platform === "win32") {
            assert.match(shellOut, /TELEM=1/, "pi 1.11+ sets POWERSHELL_TELEMETRY_OPTOUT=1");
          }
          assert.doesNotMatch(shellOut, new RegExp(FAKE_CLOUD_JWT.replace(/\./g, "\\.")));
          assert.match(shellOut, /\[teamclu:cloud-access-token redacted\]/);

          // Redacted text — never the raw JWT — sent to LLM on the following request
          const reqAfterShell = openAi.requests.filter((r) => !isTitlePrompt(r.body))[4];
          assert.ok(reqAfterShell, "LLM request after shell tool recorded");
          const serializedReq = JSON.stringify(reqAfterShell.body);
          assert.doesNotMatch(serializedReq, new RegExp(FAKE_CLOUD_JWT.replace(/\./g, "\\.")));
          assert.match(serializedReq, /\[teamclu:cloud-access-token redacted\]/);

          // 5. Question tool round-trip
          assert.equal(answeredQuestion, true);
          const qEnd = toolEnds.get("call_question");
          assert.equal(qEnd?.isError, false);
          const qText = (qEnd.result?.content ?? []).map((c) => c.text ?? "").join("\n");
          assert.match(qText, /Deploy: Yes/);
          assert.match(qText, /teamclu\.question\.settled=/);

          // 6. session_attach_file round-trip
          const attachEnd = toolEnds.get("call_attach");
          assert.equal(attachEnd?.isError, false);
          const attachPayload = JSON.parse(attachEnd.result.content[0].text);
          assert.equal(attachPayload.ok, true);
          assert.equal(attachPayload.fileName, "report.txt");

          // 7. Real stdio MCP bridge tool execution
          const mcpEnd = toolEnds.get("call_mcp");
          assert.equal(mcpEnd?.isError, false);
          assert.equal(mcpEnd.result.content[0].text, "mcp-pong:pi-1.12");

          assert.equal(finalText, "All 7 tool checks passed!");

          // 8. Knowledge gate: switching knowledgeMode="off" blocks knowledge_search until @知识库 marker
          rtCtx.state.knowledgeMode = "off";
          let kbCallCount = 0;
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["知识库门控"]);
              return;
            }
            kbCallCount += 1;
            if (kbCallCount === 1 || kbCallCount === 3) {
              sendToolCallSse(res, body.model, `call_kb_${kbCallCount}`, "knowledge_search", {
                query: "年假",
              });
            } else {
              await sendTextSse(res, body.model, ["kb-done"]);
            }
          });

          // Off without marker -> blocked
          host.send({ type: "prompt", sessionId, message: "查年假" });
          let kbBlockedEnd;
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.type === "tool_execution_end" && line.toolCallId === "call_kb_1") {
              kbBlockedEnd = line;
            }
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }
          assert.equal(kbBlockedEnd?.isError, true);
          assert.match(
            (kbBlockedEnd.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
            /knowledge_disabled/,
          );

          // Off WITH [teamclu:knowledge-requested] marker -> allowed
          host.send({
            type: "prompt",
            sessionId,
            message: "查年假\n\n[teamclu:knowledge-requested] The user explicitly asked",
          });
          let kbAllowedEnd;
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.type === "tool_execution_end" && line.toolCallId === "call_kb_3") {
              kbAllowedEnd = line;
            }
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }
          assert.equal(kbAllowedEnd?.isError, false);
          assert.equal(kbAllowedEnd.result.content[0].text, "kb-hit:年假");

          rtCtx.state.knowledgeMode = "auto";
          await host.request({ type: "close_session", sessionId });
          host.drainQueue();
        },
      );

      await t.test(
        "concurrent sessions, per-session abort, and close_session preserves shared extension runtime",
        async () => {
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["并发会话"]);
              return;
            }
            const userText = messageTextOf(lastMessage(body));
            if (userText.includes("slow-a")) {
              await sendTextSse(res, body.model, ["A1-", "A2-", "A3-", "A4-", "A5-", "A6-"], 120);
            } else if (userText.includes("fast-b")) {
              await sendTextSse(res, body.model, ["B-fast-done"], 5);
            } else if (userText.includes("after-close")) {
              await sendTextSse(res, body.model, ["B-survived-close"], 5);
            } else {
              await sendTextSse(res, body.model, ["echo:", userText], 5);
            }
          });

          const { response: sA } = await host.request({ type: "new_session" });
          const { response: sB } = await host.request({ type: "new_session" });
          const a = sA.data.sessionId;
          const b = sB.data.sessionId;
          assert.notEqual(a, b);
          await host.request({ type: "set_model", sessionId: a, provider: "team", modelId: "test-model" });
          await host.request({ type: "set_model", sessionId: b, provider: "team", modelId: "test-model" });

          host.send({ type: "prompt", sessionId: a, message: "slow-a" });
          host.send({ type: "prompt", sessionId: b, message: "fast-b" });

          let aDeltas = "";
          let bDeltas = "";
          let bSettled = false;
          let aAborted = false;
          let aSettled = false;
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline && (!bSettled || !aSettled)) {
            const line = await host.next(Math.max(500, deadline - Date.now()));
            if (line.type === "message_update" && line.assistantMessageEvent?.type === "text_delta") {
              if (line.sessionId === a) {
                aDeltas += line.assistantMessageEvent.delta;
                if (!aAborted) {
                  aAborted = true;
                  host.send({ type: "abort", sessionId: a });
                }
              } else if (line.sessionId === b) {
                bDeltas += line.assistantMessageEvent.delta;
              }
            } else if (line.type === "agent_settled") {
              if (line.sessionId === b) bSettled = true;
              if (line.sessionId === a) aSettled = true;
            }
          }

          assert.equal(bSettled, true, "fast session B finished while A streamed/aborted");
          assert.equal(bDeltas, "B-fast-done");
          assert.equal(aSettled, true, "aborted session A settled cleanly");
          assert.ok(aDeltas.length > 0, "A received at least one delta before abort");

          // Close A — scopeRunnerInvalidation must keep B's shared ExtensionRuntime healthy
          const { response: closed } = await host.request({ type: "close_session", sessionId: a });
          assert.equal(closed.data.closed, true);

          const b2Id = host.send({ type: "prompt", sessionId: b, message: "after-close" });
          let b2Text = "";
          let b2Settled = false;
          const extensionErrors = [];
          const d2 = Date.now() + 20_000;
          while (Date.now() < d2 && !b2Settled) {
            const line = await host.next(Math.max(500, d2 - Date.now()));
            if (line.type === "extension_error") extensionErrors.push(line);
            if (line.type === "response" && line.id === b2Id) {
              assert.equal(line.success, true);
            }
            if (
              line.type === "message_update" &&
              line.sessionId === b &&
              line.assistantMessageEvent?.type === "text_delta"
            ) {
              b2Text += line.assistantMessageEvent.delta;
            }
            if (line.type === "agent_settled" && line.sessionId === b) b2Settled = true;
          }
          assert.equal(b2Text, "B-survived-close");
          assert.deepEqual(extensionErrors, [], "closing A must not emit extension_error on B");

          await host.request({ type: "close_session", sessionId: b });
          host.drainQueue();
        },
      );

      await t.test(
        "open_session reuse/reopen, get_entries since, fork_session in sessionDir (1.8.0), and get_commands",
        async () => {
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["分叉测试"]);
              return;
            }
            await sendTextSse(res, body.model, ["turn-reply:", messageTextOf(lastMessage(body))]);
          });

          const { response: created } = await host.request({ type: "new_session" });
          const sessionId = created.data.sessionId;
          const sessionFile = created.data.sessionFile;
          await host.request({
            type: "set_model",
            sessionId,
            provider: "team",
            modelId: "test-model",
          });

          // Turn 1
          host.send({ type: "prompt", sessionId, message: "first-turn" });
          let leaf1 = "";
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.type === "agent_end" && line.sessionId === sessionId) leaf1 = line.leafId;
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }
          assert.ok(leaf1, "leaf1 recorded");

          // Turn 2
          host.send({ type: "prompt", sessionId, message: "second-turn" });
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }

          // get_entries since leaf1 returns only turn 2 entries
          const { response: sinceResp } = await host.request({
            type: "get_entries",
            sessionId,
            since: leaf1,
          });
          assert.ok(sinceResp.data.entries.length >= 2);
          assert.match(JSON.stringify(sinceResp.data.entries), /second-turn/);
          assert.doesNotMatch(JSON.stringify(sinceResp.data.entries), /first-turn/);

          // open_session on already-open session reuses it
          const { response: reused } = await host.request({
            type: "open_session",
            sessionPath: sessionFile,
          });
          assert.equal(reused.data.reused, true);
          assert.equal(reused.data.sessionId, sessionId);

          // fork_session at leaf1 (tests 1.8.0 SessionManager.open(path, sessionDir) contract!)
          const { response: forked } = await host.request({
            type: "fork_session",
            parentSessionPath: sessionFile,
            forkLeafId: leaf1,
          });
          assert.notEqual(forked.data.sessionFile, sessionFile);
          assert.equal(
            path.dirname(path.resolve(forked.data.sessionFile)),
            path.resolve(host.dirs.sessionDir),
            "branched session must stay inside --session-dir, not default ~/.pi dir",
          );
          const forkedContent = fs.readFileSync(forked.data.sessionFile, "utf8");
          assert.match(forkedContent, /first-turn/);
          assert.doesNotMatch(forkedContent, /second-turn/);

          // Open the forked session and verify get_state + get_commands
          const { response: openedFork } = await host.request({
            type: "open_session",
            sessionPath: forked.data.sessionFile,
          });
          assert.equal(openedFork.data.reused, false);
          const { response: state } = await host.request({
            type: "get_state",
            sessionId: openedFork.data.sessionId,
          });
          assert.equal(state.data.isStreaming, false);
          assert.ok(state.data.messageCount >= 2);

          const { response: cmds } = await host.request({
            type: "get_commands",
            sessionId: openedFork.data.sessionId,
          });
          assert.ok(Array.isArray(cmds.data.commands));

          // Missing session file fails cleanly
          await host.requestExpectFailure({
            type: "open_session",
            sessionPath: path.join(host.dirs.sessionDir, "does-not-exist.jsonl"),
          });

          await host.request({ type: "close_session", sessionId });
          await host.request({ type: "close_session", sessionId: openedFork.data.sessionId });
          host.drainQueue();
        },
      );

      await t.test(
        "provider auth: auth_list (1.12.0 providers), auth_models_{get,put,delete} preserve keys + refresh, auth_login_start validation",
        async () => {
          const { response: listResp } = await host.request({ type: "auth_list" });
          assert.equal(
            path.resolve(listResp.data.agentDir),
            path.resolve(host.dirs.agentDir),
            "PI_CODING_AGENT_DIR honoured by pi.getAgentDir()",
          );
          const providers = listResp.data.providers;
          assert.ok(Array.isArray(providers) && providers.length > 5);
          const ids = new Set(providers.map((p) => p.id));
          for (const expected of ["anthropic", "openai", "openai-codex", "google", "openrouter"]) {
            assert.ok(ids.has(expected), `expected built-in provider ${expected}`);
          }
          for (const p of providers) {
            assert.equal(typeof p.id, "string");
            assert.equal(typeof p.name, "string");
            assert.equal(typeof p.configured, "boolean");
            assert.ok(Array.isArray(p.methods));
          }

          const modelsJson = path.join(host.dirs.agentDir, "models.json");
          fs.writeFileSync(
            modelsJson,
            JSON.stringify({
              someTopLevel: 99,
              providers: {
                "hand-written": {
                  baseUrl: "http://127.0.0.1:11434/v1",
                  api: "openai-completions",
                  apiKey: "ollama",
                  modelOverrides: { x: { reasoning: false } },
                  models: [{ id: "kept-model", name: "Kept" }],
                },
              },
            }),
          );

          await host.request({
            type: "auth_models_put",
            providerId: "custom-vllm",
            provider: {
              baseUrl: "http://127.0.0.1:18000/v1",
              api: "openai-completions",
              apiKey: "vllm-key",
              models: [{ id: "local-qwen", name: "Local Qwen" }],
            },
          });

          const doc = JSON.parse(fs.readFileSync(modelsJson, "utf8"));
          assert.equal(doc.someTopLevel, 99);
          assert.equal(doc.providers["hand-written"].modelOverrides.x.reasoning, false);
          assert.equal(doc.providers["custom-vllm"].apiKey, "vllm-key");

          const { response: avail } = await host.request({ type: "get_available_models" });
          assert.ok(
            avail.data.models.some((m) => m.provider === "custom-vllm" && m.id === "local-qwen"),
            "custom-vllm/local-qwen must appear after auth_models_put refresh",
          );

          await host.request({ type: "auth_models_delete", providerId: "custom-vllm" });
          const afterDel = JSON.parse(fs.readFileSync(modelsJson, "utf8"));
          assert.equal(afterDel.providers["custom-vllm"], undefined);
          assert.ok(afterDel.providers["hand-written"]);

          await host.requestExpectFailure({
            type: "auth_login_start",
            loginId: "bad-1",
            providerId: "no-such-provider",
            authType: "oauth",
          });
          await host.requestExpectFailure({
            type: "auth_login_start",
            loginId: "bad-2",
            providerId: "anthropic",
            authType: "magic",
          });
        },
      );

      await t.test(
        "provider errors & retries: 400 emits stopReason=error + willRetry=false + agent_settled; 503 retries transparently",
        async () => {
          let flakyAttempts = 0;
          openAi.setHandler(async (body, _req, res) => {
            if (isTitlePrompt(body)) {
              await sendTextSse(res, body.model, ["错误测试"]);
              return;
            }
            const text = messageTextOf(lastMessage(body));
            if (text.includes("trigger-400")) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: { message: "Simulated bad request 400" } }));
              return;
            }
            if (text.includes("trigger-503-once")) {
              flakyAttempts += 1;
              if (flakyAttempts === 1) {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "Service temporarily unavailable" } }));
                return;
              }
              await sendTextSse(res, body.model, ["recovered-after-503"]);
              return;
            }
            await sendTextSse(res, body.model, ["ok"]);
          });

          const { response: created } = await host.request({ type: "new_session" });
          const sessionId = created.data.sessionId;
          await host.request({
            type: "set_model",
            sessionId,
            provider: "team",
            modelId: "test-model",
          });

          // Non-retryable 400
          host.send({ type: "prompt", sessionId, message: "trigger-400" });
          const errEvents = [];
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.sessionId === sessionId) errEvents.push(line);
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }
          const failedEnd = errEvents.find(
            (e) => e.type === "message_end" && e.message?.role === "assistant",
          );
          assert.ok(failedEnd, "assistant message_end received on 400");
          assert.equal(failedEnd.message.stopReason, "error");
          assert.match(String(failedEnd.message.errorMessage ?? ""), /Simulated bad request 400|400/);
          const agentEnd = errEvents.find((e) => e.type === "agent_end");
          assert.ok(agentEnd);
          assert.equal(agentEnd.willRetry, false);

          // Transient 503 succeeds on retry
          host.send({ type: "prompt", sessionId, message: "trigger-503-once" });
          const retryEvents = [];
          let recoveredText = "";
          while (true) {
            const line = await host.next(REQUEST_TIMEOUT_MS);
            if (line.sessionId === sessionId) {
              retryEvents.push(line);
              if (
                line.type === "message_update" &&
                line.assistantMessageEvent?.type === "text_delta"
              ) {
                recoveredText += line.assistantMessageEvent.delta;
              }
            }
            if (line.type === "agent_settled" && line.sessionId === sessionId) break;
          }
          assert.ok(flakyAttempts >= 2, `expected retry on 503, attempts=${flakyAttempts}`);
          assert.ok(
            retryEvents.some((e) => e.type === "agent_end" && e.willRetry === true),
            "first failed attempt must emit agent_end with willRetry: true",
          );
          assert.equal(recoveredText, "recovered-after-503");

          await host.request({ type: "close_session", sessionId });
        },
      );

      await t.test("clean shutdown on stdin EOF (ModelRuntime.dispose, no hanging timers)", async () => {
        const exitResult = await host.closeAndCleanup();
        assert.notEqual(exitResult, "timeout", "host must exit cleanly on stdin EOF");
        assert.equal(exitResult.code, 0, `expected exit code 0, got ${JSON.stringify(exitResult)}`);
      });
    } finally {
      await host.closeAndCleanup().catch(() => {});
      await openAi.close();
      await rtCtx.close();
      fs.rmSync(mcpDir, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------------------
// Suite 3: LegacyRpc rollback mode (`node <pi>/dist/cli.js --mode rpc`)
// ---------------------------------------------------------------------------

test(
  "real pi 1.12.0 LegacyRpc (`dist/cli.js --mode rpc`) boots, loads extension, and answers get_state / get_available_models",
  { skip: skipReason },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-real-pi-rpc-"));
    const cwd = path.join(tmp, "worktree");
    const sessionDir = path.join(tmp, "sessions");
    const agentDir = path.join(tmp, "pi-agent");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    const extPath = materializeExtensionLayout(tmp);

    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      TEAMCLU_TEAM_PROVIDER: JSON.stringify({
        name: "TeamLegacy",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeyEnv: "tc_gateway_token",
        models: [{ id: "legacy-model", name: "Legacy Model" }],
      }),
      tc_gateway_token: "legacy-tok",
    };
    delete env.TEAMCLU_MCP_SERVERS;
    delete env.TEAMCLU_MCP_CONFIG_PATH;
    delete env.TEAMCLU_RUNTIME_CONTEXT_SOCK;
    delete env.TEAMCLU_RUNTIME_CONTEXT_URL;

    const child = spawn(
      process.execPath,
      [
        path.join(piPackageRoot, "dist", "cli.js"),
        "--mode",
        "rpc",
        "--session-dir",
        sessionDir,
        "-e",
        extPath,
      ],
      { cwd, env, stdio: ["pipe", "pipe", "pipe"] },
    );

    const rpc = new RealPiHost(child, { tmp, cwd, sessionDir, agentDir });
    try {
      const { response: state } = await rpc.request({ type: "get_state" }, BOOT_TIMEOUT_MS);
      assert.equal(state.data.isStreaming, false);
      assert.ok(state.data.sessionFile, "legacy rpc sessionFile populated");

      const { response: models } = await rpc.request({ type: "get_available_models" }, REQUEST_TIMEOUT_MS);
      assert.ok(
        models.data.models.some((m) => m.provider === "team" && m.id === "legacy-model"),
        "team provider registered in legacy --mode rpc as well",
      );
    } finally {
      await rpc.closeAndCleanup().catch(() => {});
    }
  },
);
