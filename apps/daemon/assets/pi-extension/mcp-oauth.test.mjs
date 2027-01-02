import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMcpOAuth,
  headersHaveAuthorization,
  listenForCallback,
  mcpOAuthErrorCode,
  oauthStorePath,
} from "./mcp-oauth.mjs";

const SERVER = "https://mcp.example.com/mcp";
const AUTH = "https://auth.example.com";
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** An in-memory MCP + authorization server and the SDK helpers that talk to it. */
function fakeWorld(t) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-oauth-"));
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));
  const file = oauthStorePath(SERVER, storeDir);
  const world = {
    storeDir,
    file,
    valid: new Set(),
    grants: new Map(), // refresh token -> client id
    refreshes: [],
    opened: [],
    registered: 0,
    issued: 0,
    tokenStatus: 0,
    approve: true,
    metadata: true,
    store: () => JSON.parse(fs.readFileSync(file, "utf8")),
    seed: (value) => fs.writeFileSync(file, JSON.stringify(value)),
  };
  const issue = (clientId) => {
    const n = ++world.issued;
    world.valid.add(`access-${n}`);
    world.grants.set(`refresh-${n}`, clientId);
    return { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "bearer" };
  };
  world.signInAs = (clientId) => {
    const tokens = issue(clientId);
    world.seed({ tokens, clientInformation: { client_id: clientId }, port: 50000, state: "old", codeVerifier: "old" });
    return tokens;
  };

  const fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    if (url.origin === AUTH) {
      await tick();
      const { grant, clientId, refreshToken } = JSON.parse(init.body);
      if (world.tokenStatus) return new Response("down", { status: world.tokenStatus });
      if (grant === "refresh") {
        world.refreshes.push(clientId);
        if (world.grants.get(refreshToken) !== clientId) return new Response("invalid_grant", { status: 400 });
        world.grants.delete(refreshToken);
      }
      return Response.json(issue(clientId));
    }
    const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "");
    return world.valid.has(token) ? new Response("ok") : new Response("", { status: 401 });
  };
  const post = async (fetchFn, body) => {
    const res = await fetchFn(`${AUTH}/token`, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) throw Object.assign(new Error(await res.text()), { errorCode: "invalid_grant" });
    return res.json();
  };
  const sdk = {
    extractWWWAuthenticateParams: () => ({ scope: "default" }),
    discoverOAuthServerInfo: async () => ({
      authorizationServerUrl: AUTH,
      authorizationServerMetadata: world.metadata ? {} : undefined,
    }),
    selectResourceURL: async () => undefined,
    refreshAuthorization: (_s, o) =>
      post(o.fetchFn, { grant: "refresh", clientId: o.clientInformation.client_id, refreshToken: o.refreshToken }),
    exchangeAuthorization: (_s, o) => post(o.fetchFn, { grant: "code", clientId: o.clientInformation.client_id }),
    registerClient: async () => ({ client_id: `client-${++world.registered}` }),
    startAuthorization: async (_s, o) => ({
      authorizationUrl: new URL(`${AUTH}/authorize?${new URLSearchParams({ state: o.state, redirect_uri: o.redirectUrl })}`),
      codeVerifier: "verifier",
    }),
  };
  world.complete = (href, params = { code: "c" }) => {
    const q = new URL(href).searchParams;
    const cb = new URL(q.get("redirect_uri"));
    cb.search = new URLSearchParams({ state: q.get("state"), ...params }).toString();
    return globalThis.fetch(cb);
  };
  world.client = (opts = {}) =>
    createMcpOAuth("notion", SERVER, sdk, {
      storeDir,
      fetch,
      timeoutMs: 5_000,
      openBrowser: (href) => {
        world.opened.push(href);
        if (world.approve) void world.complete(href);
      },
      ...opts,
    });
  return world;
}

const refused = (client) => mcpOAuthErrorCode(client.explain(Object.assign(new Error("http"), { code: 401 })));

test("servers with their own Authorization header are recognized", () => {
  assert.equal(headersHaveAuthorization({ Authorization: "Bearer x" }), true);
  assert.equal(headersHaveAuthorization({ Accept: "application/json" }), false);
});

test("a 401 never opens the browser and is remembered for the next start", async (t) => {
  const world = fakeWorld(t);
  const client = world.client();
  assert.equal((await client.fetch(SERVER)).status, 401);
  assert.equal(refused(client), "required");
  assert.equal(world.opened.length, 0);
  assert.equal(world.registered, 0);
  assert.equal(world.client().needsSignIn(), true);
});

test("a 401 from a server without OAuth stays a plain error", async (t) => {
  const world = fakeWorld(t);
  world.metadata = false;
  const client = world.client();
  await client.fetch(SERVER);
  assert.equal(refused(client), undefined);
  assert.equal(fs.existsSync(world.file), false);
});

test("concurrent 401s refresh once, with the client the tokens belong to", async (t) => {
  const world = fakeWorld(t);
  world.signInAs("original");
  world.valid.clear();
  const a = world.client();
  const b = world.client();
  const results = await Promise.all([a.fetch(SERVER), a.fetch(SERVER, { method: "POST" }), b.fetch(SERVER)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.deepEqual(world.refreshes, ["original"]);
  const saved = world.store();
  assert.equal(saved.clientInformation.client_id, "original");
  assert.equal(saved.tokens.access_token, "access-2");
  assert.equal(saved.codeVerifier, undefined);
});

test("a refresh waits for another process's lock and adopts its tokens", async (t) => {
  const world = fakeWorld(t);
  world.signInAs("original");
  world.valid.clear();
  const lock = `${world.file}.lock`;
  fs.writeFileSync(lock, JSON.stringify({ id: "other", pid: process.pid, expiresAt: Date.now() + 60_000 }));
  const pending = world.client().fetch(SERVER);
  await tick(150);
  world.signInAs("original");
  fs.rmSync(lock);
  assert.equal((await pending).status, 200);
  assert.deepEqual(world.refreshes, []);
});

test("a lock left by a dead process is taken over", async (t) => {
  const world = fakeWorld(t);
  world.signInAs("original");
  world.valid.clear();
  fs.writeFileSync(`${world.file}.lock`, JSON.stringify({ id: "dead", pid: 2 ** 30, expiresAt: Date.now() + 60_000 }));
  assert.equal((await world.client().fetch(SERVER)).status, 200);
});

test("a refused refresh drops the mismatched pair; an outage keeps it", async (t) => {
  const world = fakeWorld(t);
  const tokens = world.signInAs("original");
  world.seed({ tokens, clientInformation: { client_id: "someone-else" } });
  world.valid.clear();

  world.tokenStatus = 503;
  const client = world.client();
  await client.fetch(SERVER);
  assert.equal(refused(client), "failed");
  assert.equal(world.store().tokens.refresh_token, tokens.refresh_token);

  world.tokenStatus = 0;
  await client.fetch(SERVER);
  assert.equal(refused(client), "required");
  assert.equal(world.store().tokens, undefined);
  assert.equal(world.store().clientInformation, undefined);
  assert.equal(world.opened.length, 0);
});

test("concurrent sign-ins share one browser flow and store a matching pair", async (t) => {
  const world = fakeWorld(t);
  const a = world.client();
  const b = world.client();
  await Promise.all([a.signIn().done, b.signIn().done]);
  assert.equal(world.opened.length, 1);
  const saved = world.store();
  assert.equal(world.grants.get(saved.tokens.refresh_token), saved.clientInformation.client_id);
  assert.equal((await b.fetch(SERVER)).status, 200);
});

test("a sign-in joins the flow another process is running", async (t) => {
  const world = fakeWorld(t);
  const lock = `${world.file}.signin.lock`;
  fs.writeFileSync(lock, JSON.stringify({ id: "other", pid: process.pid, expiresAt: Date.now() + 60_000, url: "https://x/" }));
  const flow = world.client().signIn();
  assert.equal(await flow.url, "https://x/");
  world.signInAs("other");
  fs.rmSync(lock);
  await flow.done;
  assert.equal(world.opened.length, 0);
});

test("an abandoned sign-in fails once and starts a cooldown", async (t) => {
  const world = fakeWorld(t);
  world.approve = false;
  const client = world.client({ timeoutMs: 50 });
  await assert.rejects(client.signIn().done, (e) => mcpOAuthErrorCode(e) === "failed" && /timed out/.test(e.message));
  assert.equal(world.opened.length, 1);
  assert.equal(client.coolingDown(), true);
  assert.equal(fs.existsSync(`${world.file}.signin.lock`), false);
});

test("the callback ignores stale tabs and reports success only after the exchange", async () => {
  let fail = false;
  const start = () =>
    listenForCallback("good", async (code) => {
      if (fail) throw new Error("exchange failed");
      return code;
    });
  const ok = await start();
  assert.equal((await fetch(`${ok.redirectUrl}?code=x&state=old`)).status, 400);
  assert.equal((await fetch(`${ok.redirectUrl}?code=abc&state=good`)).status, 200);
  assert.equal(await ok.wait(1_000, "notion"), "abc");
  ok.close();

  fail = true;
  const bad = await start();
  assert.equal((await fetch(`${bad.redirectUrl}?code=abc&state=good`)).status, 400);
  await assert.rejects(bad.wait(1_000, "notion"), /exchange failed/);
  bad.close();
});
