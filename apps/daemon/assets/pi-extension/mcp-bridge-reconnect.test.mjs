// Runs the real extension (through pi's jiti) against stub stdio MCP servers:
// - kills a server and checks that the next tool call reconnects instead of
//   failing with the SDK's "Not connected" for the rest of the host's life;
// - rewrites the effective MCP file (`TEAMCLU_MCP_CONFIG_PATH`) the way amuxd
//   does and checks that a server still listed stays connected while a new one
//   is bridged.
//
// It needs pi's installed node_modules (jiti + @modelcontextprotocol/sdk),
// which CI does not have, so it is not in ci.yml and skips without them. Run it
// locally after changing the MCP bridge:
//
//   node --test apps/daemon/assets/pi-extension/mcp-bridge-reconnect.test.mjs
//
// Point TEAMCLU_PI_NODE_MODULES at a pi install's node_modules to use one other
// than ~/.amuxd/cache/pi/node_modules.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeModules =
  process.env.TEAMCLU_PI_NODE_MODULES ?? path.join(os.homedir(), ".amuxd/cache/pi/node_modules");

const SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function copyExtension(dir) {
  fs.copyFileSync(path.join(here, "teamclu.ts"), path.join(dir, "teamclu.ts"));
  fs.copyFileSync(path.join(here, "knowledge-gate.mjs"), path.join(dir, "knowledge-gate.mjs"));
  fs.copyFileSync(path.join(here, "shell-session.mjs"), path.join(dir, "shell-session.mjs"));
  fs.copyFileSync(path.join(here, "mcp-oauth.mjs"), path.join(dir, "mcp-oauth.mjs"));
}

function findJiti() {
  for (const from of [
    path.join(nodeModules, "@earendil-works/pi-coding-agent/package.json"),
    path.join(nodeModules, "package.json"),
  ]) {
    try {
      return createRequire(from)("jiti");
    } catch {}
  }
  return null;
}

const jitiModule = fs.existsSync(path.join(nodeModules, "@modelcontextprotocol/sdk")) ? findJiti() : null;

async function closeAllBridges() {
  globalThis.__teamcluMcpWatchState?.close?.();
  const bridges = globalThis.__teamcluMcpBridges;
  if (!bridges) return;
  for (const entry of bridges.values()) {
    entry.disposed = true;
    try {
      const bridge = await entry.ready;
      await bridge.close();
    } catch {}
  }
  bridges.clear();
}

const STUB_SERVER = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const server = new McpServer({ name: "stub", version: "1.0.0" });
server.tool("whoami", "the server's pid", async () => ({
  content: [{ type: "text", text: String(process.pid) }],
}));
server.tool("crash", "exit the server", async () => {
  setTimeout(() => process.exit(1), 10);
  return { content: [{ type: "text", text: "exiting" }] };
});
await server.connect(new StdioServerTransport());
`;

test(
  "an MCP server that exits is reconnected on the next tool call",
  { skip: jitiModule ? false : `pi node_modules not found at ${nodeModules}` },
  async () => {
    // The extension resolves the SDK by walking up from its own file, so it
    // runs from a temp dir with pi's node_modules linked in beside it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-reconnect-"));
    fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), SYMLINK_TYPE);
    copyExtension(dir);
    fs.writeFileSync(path.join(dir, "stub.mjs"), STUB_SERVER);

    process.env.TEAMCLU_MCP_SERVERS = JSON.stringify({
      stub: { type: "local", command: [process.execPath, path.join(dir, "stub.mjs")] },
    });
    delete process.env.TEAMCLU_MCP_CONFIG_PATH;
    delete process.env.TEAMCLU_MCP_TOOL_CACHE_DIR;

    const jiti = jitiModule.createJiti(import.meta.url);
    const extension = await jiti.import(path.join(dir, "teamclu.ts"));

    const tools = new Map();
    const pi = new Proxy(
      { registerTool: (tool) => tools.set(tool.name, tool) },
      { get: (target, key) => target[key] ?? (() => {}) },
    );
    await extension.default(pi);

    const call = async (suffix) => {
      const name = [...tools.keys()].find((n) => n.endsWith(suffix));
      assert.ok(name, `tool ${suffix} registered (have: ${[...tools.keys()].join(", ")})`);
      const result = await tools.get(name).execute("call", {}, undefined, undefined, { ui: {} });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return result.content[0].text;
    };

    try {
      const firstPid = await call("whoami");
      await call("crash");
      // Let the child exit and the transport report the close.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const secondPid = await call("whoami");
      assert.notEqual(secondPid, firstPid, "a new server process answered");
      assert.equal(await call("whoami"), secondPid, "the new connection is reused");
    } finally {
      await call("crash").catch(() => {});
      await closeAllBridges();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "rewriting the effective MCP file keeps listed servers and bridges new ones",
  { skip: jitiModule ? false : `pi node_modules not found at ${nodeModules}` },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-effective-"));
    fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), SYMLINK_TYPE);
    copyExtension(dir);
    fs.writeFileSync(path.join(dir, "stub.mjs"), STUB_SERVER);

    const stub = { type: "local", command: [process.execPath, path.join(dir, "stub.mjs")] };
    const effective = path.join(dir, "ws", "mcp.effective.json");
    fs.mkdirSync(path.dirname(effective));
    const writeEffective = (mcp) =>
      fs.writeFileSync(effective, JSON.stringify({ workspace: "/ws", mcp }));
    writeEffective({ "teamclu-introspect": stub });
    process.env.TEAMCLU_MCP_SERVERS = JSON.stringify({ "teamclu-introspect": stub });
    process.env.TEAMCLU_MCP_CONFIG_PATH = effective;
    delete process.env.TEAMCLU_MCP_TOOL_CACHE_DIR;
    // A fresh module instance: the bridge registry and watcher live on globalThis.
    delete globalThis.__teamcluMcpBridges;
    delete globalThis.__teamcluMcpSdk;
    delete globalThis.__teamcluMcpToolOwners;
    delete globalThis.__teamcluMcpWatchState;

    const jiti = jitiModule.createJiti(import.meta.url, { moduleCache: false });
    const extension = await jiti.import(path.join(dir, "teamclu.ts"));
    const tools = new Map();
    const pi = new Proxy(
      { registerTool: (tool) => tools.set(tool.name, tool) },
      { get: (target, key) => target[key] ?? (() => {}) },
    );
    await extension.default(pi);
    const call = async (name) => {
      const result = await tools.get(name).execute("call", {}, undefined, undefined, { ui: {} });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return result.content[0].text;
    };
    const whoami = () => [...tools.keys()].find((n) => n.endsWith("whoami"));

    try {
      const firstName = whoami();
      const firstPid = await call(firstName);

      // amuxd rewrites the file with the same server plus a new one.
      writeEffective({ "teamclu-introspect": stub, "added-later": stub });
      const whoamis = () => [...tools.keys()].filter((n) => n.endsWith("whoami")).length;
      for (let i = 0; i < 40 && whoamis() < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(await call(firstName), firstPid, "the listed server kept its connection");
      const added = [...tools.keys()].filter((n) => n.endsWith("whoami") && n !== firstName);
      assert.equal(added.length, 1, `new server bridged (have: ${[...tools.keys()].join(", ")})`);
      assert.notEqual(await call(added[0]), firstPid);
    } finally {
      for (const name of tools.keys()) {
        if (name.endsWith("crash")) await call(name).catch(() => {});
      }
      await closeAllBridges();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a new session bridges from the effective file, not the host's spawn snapshot",
  { skip: jitiModule ? false : `pi node_modules not found at ${nodeModules}` },
  async () => {
    // #2059: amuxd keeps a live host when the MCP list changes and rewrites the
    // effective file instead. A session that starts on that host afterwards
    // must see the file's list; the spawn-time env would drop `added-later`.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-session-"));
    fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), SYMLINK_TYPE);
    copyExtension(dir);
    fs.writeFileSync(path.join(dir, "stub.mjs"), STUB_SERVER);

    const stub = { type: "local", command: [process.execPath, path.join(dir, "stub.mjs")] };
    const effective = path.join(dir, "ws", "mcp.effective.json");
    fs.mkdirSync(path.dirname(effective));
    fs.writeFileSync(
      effective,
      JSON.stringify({ workspace: "/ws", mcp: { "teamclu-introspect": stub, "added-later": stub } }),
    );
    process.env.TEAMCLU_MCP_SERVERS = JSON.stringify({ "teamclu-introspect": stub });
    process.env.TEAMCLU_MCP_CONFIG_PATH = effective;
    delete process.env.TEAMCLU_MCP_TOOL_CACHE_DIR;
    delete globalThis.__teamcluMcpBridges;
    delete globalThis.__teamcluMcpSdk;
    delete globalThis.__teamcluMcpToolOwners;
    delete globalThis.__teamcluMcpWatchState;

    const jiti = jitiModule.createJiti(import.meta.url, { moduleCache: false });
    const extension = await jiti.import(path.join(dir, "teamclu.ts"));
    const tools = new Map();
    const pi = new Proxy(
      { registerTool: (tool) => tools.set(tool.name, tool) },
      { get: (target, key) => target[key] ?? (() => {}) },
    );
    const call = async (name) => {
      const result = await tools.get(name).execute("call", {}, undefined, undefined, { ui: {} });
      return result.content[0].text;
    };

    try {
      await extension.default(pi);
      const whoamis = [...tools.keys()].filter((n) => n.endsWith("whoami"));
      assert.equal(whoamis.length, 2, `both servers in the file are bridged (have: ${[...tools.keys()].join(", ")})`);
    } finally {
      for (const name of tools.keys()) {
        if (name.endsWith("crash")) await call(name).catch(() => {});
      }
      await closeAllBridges();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

/** A minimal OAuth-protected streamable HTTP MCP server. */
async function startOAuthMcpServer() {
  const state = { valid: new Set(), grants: new Map(), n: 0, refreshes: 0, allowAnonymousInit: false };
  let base;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    const { pathname } = new URL(req.url, base);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (pathname.startsWith("/.well-known/oauth-authorization-server")) {
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (pathname === "/register") return json(201, { ...JSON.parse(body), client_id: `client-${++state.n}` });
    if (pathname === "/token") {
      const form = new URLSearchParams(body);
      const clientId = form.get("client_id");
      if (form.get("grant_type") === "refresh_token") {
        state.refreshes++;
        if (state.grants.get(form.get("refresh_token")) !== clientId) return json(400, { error: "invalid_grant" });
        state.grants.delete(form.get("refresh_token"));
      }
      const n = ++state.n;
      state.valid.add(`access-${n}`);
      state.grants.set(`refresh-${n}`, clientId);
      return json(200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "bearer" });
    }
    const rpc = body ? JSON.parse(body) : {};
    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    const anonymous = state.allowAnonymousInit && /initialize/.test(rpc.method ?? "");
    if (!anonymous && !state.valid.has(token)) {
      return json(401, {}, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
    }
    if (req.method === "GET") return json(405, {});
    if (rpc.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    const result =
      rpc.method === "initialize"
        ? { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "o", version: "1" } }
        : rpc.method === "tools/list"
          ? { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: token }] };
    json(200, { jsonrpc: "2.0", id: rpc.id, result });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    url: `${base}/mcp`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test(
  "an OAuth MCP server signs in only on request and refreshes silently",
  { skip: jitiModule ? false : `pi node_modules not found at ${nodeModules}` },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-oauth-bridge-"));
    fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), SYMLINK_TYPE);
    copyExtension(dir);
    const oauthDir = path.join(dir, "oauth");
    const remote = await startOAuthMcpServer();
    process.env.TEAMCLU_MCP_SERVERS = JSON.stringify({ notes: { type: "remote", url: remote.url } });
    process.env.TEAMCLU_MCP_OAUTH_DIR = oauthDir;
    process.env.TEAMCLU_MCP_OAUTH_NO_BROWSER = "1";
    process.env.TEAMCLU_MCP_TOOL_CACHE_DIR = dir;
    delete process.env.TEAMCLU_MCP_CONFIG_PATH;

    const lockFiles = () => (fs.existsSync(oauthDir) ? fs.readdirSync(oauthDir).filter((f) => f.endsWith(".signin.lock")) : []);
    const approve = async () => {
      for (let i = 0; i < 100; i++) {
        const [lock] = lockFiles();
        const href = lock && JSON.parse(fs.readFileSync(path.join(oauthDir, lock), "utf8")).url;
        if (href) {
          const q = new URL(href).searchParams;
          const cb = new URL(q.get("redirect_uri"));
          cb.search = new URLSearchParams({ code: "c", state: q.get("state") }).toString();
          assert.equal((await fetch(cb)).status, 200);
          return;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.fail("no sign-in started");
    };
    const start = async () => {
      await closeAllBridges();
      for (const k of ["__teamcluMcpBridges", "__teamcluMcpSdk", "__teamcluMcpToolOwners", "__teamcluMcpWatchState"]) {
        delete globalThis[k];
      }
      const extension = await jitiModule.createJiti(import.meta.url, { moduleCache: false }).import(path.join(dir, "teamclu.ts"));
      const tools = new Map();
      await extension.default(
        new Proxy({ registerTool: (tool) => tools.set(tool.name, tool) }, { get: (t, k) => t[k] ?? (() => {}) }),
      );
      const call = (name) => tools.get(name).execute("call", {}, undefined, undefined, { ui: {} });
      return { tools, call };
    };

    try {
      // Refused at `tools/list`, after the handshake itself went through.
      remote.state.allowAnonymousInit = true;
      let host = await start();
      assert.ok(host.tools.has("notes_sign_in"), `sign-in tool offered (have: ${[...host.tools.keys()]})`);
      assert.equal(lockFiles().length, 0, "connecting in the background starts no sign-in");
      remote.state.allowAnonymousInit = false;

      const [signedIn] = await Promise.all([host.call("notes_sign_in"), approve()]);
      assert.notEqual(signedIn.isError, true, JSON.stringify(signedIn.content));
      const first = (await host.call("whoami")).content[0].text;

      remote.state.valid.clear();
      const second = (await host.call("whoami")).content[0].text;
      assert.notEqual(second, first);
      assert.equal(remote.state.refreshes, 1);

      // Revoked: the next host keeps the cached tools and signs in when one is used.
      remote.state.valid.clear();
      remote.state.grants.clear();
      host = await start();
      assert.ok(host.tools.has("whoami"));
      await globalThis.__teamcluMcpBridges.get("notes").ready.catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(host.tools.has("notes_sign_in"));
      assert.equal(lockFiles().length, 0);
      const [again] = await Promise.all([host.call("whoami"), approve()]);
      assert.match(again.content[0].text, /^access-/);

      // Revoked mid-session.
      remote.state.valid.clear();
      remote.state.grants.clear();
      const [third] = await Promise.all([host.call("whoami"), approve()]);
      assert.notEqual(third.content[0].text, again.content[0].text);
    } finally {
      await closeAllBridges();
      remote.close();
      for (const k of ["TEAMCLU_MCP_OAUTH_DIR", "TEAMCLU_MCP_OAUTH_NO_BROWSER", "TEAMCLU_MCP_TOOL_CACHE_DIR"]) {
        delete process.env[k];
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
