import { test } from "node:test";
import assert from "node:assert/strict";
import { registerApps, stripUrlCredentials } from "../src/lib/routes/apps.js";
import { registerAppGitRoutes } from "../src/lib/forge/git-routes.js";
import { makeForgeHeartbeat } from "../src/lib/forge/index.js";
import { Hono } from "hono";
import { appsRepo, appsSupabase } from "./fixtures/apps-repository.js";
import { createHonoRouterAdapter } from "../src/lib/hono-adapter.js";

function makeRouter() {
  const routes = [];
  // Mirrors the real adapter's (path, options?, handler) overload: the storage
  // STS route registers with `{ auth: "app-token" }`, and a two-argument fake
  // would silently hand back the options object as the handler.
  const add = (method) => (p, optionsOrHandler, maybeHandler) => {
    const [options, handler] =
      typeof optionsOrHandler === "function"
        ? [{}, optionsOrHandler]
        : [optionsOrHandler, maybeHandler];
    routes.push([method, p, handler, options]);
  };
  const router = {
    get: add("GET"),
    post: add("POST"),
    patch: add("PATCH"),
    put: add("PUT"),
    delete: add("DELETE"),
  };
  return { router, routes };
}

/** base64url, the way the client encodes a file path into one URL segment. */
function b64url(s) {
  return Buffer.from(s, "utf8").toString("base64url");
}

function findRoute(routes, method, path) {
  const hit = routes.find((r) => r[0] === method && r[1] === path);
  assert.ok(hit, `route not registered: ${method} ${path}`);
  return hit;
}

test("app settings PATCH returns actionable 403 only for a visible app", async () => {
  const app = new Hono();
  const repo = appsRepo(appsSupabase({
    seed: {
      apps: [{ id: "visible", visibility: "team", created_by_actor_id: "creator" }],
    },
    actorRow: { id: "org-reader" },
  }));
  registerApps(createHonoRouterAdapter(app, {
    createRepository: () => repo,
    createAuthRepository: () => ({}),
  }));
  const patch = (id: string) => app.request(`/v1/apps/${id}`, {
    method: "PATCH",
    headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify({ authMode: "platform" }),
  });
  type ErrorEnvelope = { error: { code: string; message: string } };
  const denied = await patch("visible");
  assert.equal(denied.status, 403);
  const { error } = await denied.json() as ErrorEnvelope;
  assert.equal(error.code, "app_admin_required");
  assert.match(error.message, /ask an app admin/i);

  const hidden = await patch("hidden");
  assert.equal(hidden.status, 404);
  assert.equal((await hidden.json() as ErrorEnvelope).error.code, "not_found");
});

test("POST deploy/preflight forwards declaration and revision without minting a handle", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const body = { revision: "a".repeat(40), declaration: { build: { kind: "node" } }, migrationIntent: true };
  let seen: unknown;
  const result = await findRoute(routes, "POST", "/v1/apps/:appId/deploy/preflight")[2]({
    params: { appId: "app-1" }, json: body,
    repository: { preflightAppDeploy: async (_id: string, input: unknown) => { seen = input; return { token: "opaque", preview: {} }; } },
  });
  assert.deepEqual(seen, body);
  assert.equal(result.body.token, "opaque");
});

test("DELETE deploy/preflight only withdraws the matching reservation", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const body = { deployToken: "owned-token" };
  let seen;
  const result = await findRoute(routes, "DELETE", "/v1/apps/:appId/deploy/preflight")[2]({
    params: { appId: "app-1" }, json: body,
    repository: { cancelAppDeployPreflight: async (id, input) => { seen = { id, input }; return { cancelled: false }; } },
  });
  assert.deepEqual(seen, { id: "app-1", input: body });
  assert.deepEqual(result.body, { cancelled: false });
});

test("POST /v1/apps creates and returns 201", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps")[2];
  const created = { id: "app-1", name: "X" };
  const res = await post({ json: { teamId: "t1", name: "X", type: "fullstack_tanstack_postgres" }, repository: { createApp: async () => created } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, created);
});

test("POST /v1/apps passes an optional gitRemoteUrl through", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps")[2];
  let seen;
  const repository = { createApp: async (input) => { seen = input; return { id: "app-1" }; } };

  await post({ json: { teamId: "t1", name: "X", type: "static_web", gitRemoteUrl: "  git@github.com:owner/repo.git " }, repository });
  assert.equal(seen.gitRemoteUrl, "git@github.com:owner/repo.git", "trimmed and forwarded");

  await post({ json: { teamId: "t1", name: "X", type: "static_web" }, repository });
  assert.equal(seen.gitRemoteUrl, null, "absent means no import, not undefined");

  await post({ json: { teamId: "t1", name: "X", type: "static_web", gitRemoteUrl: "   " }, repository });
  assert.equal(seen.gitRemoteUrl, null, "an empty field is the same as none");
});

test("a pasted token never reaches the stored repo URL", async () => {
  // `apps.git_remote_url` is handed to every member who can see the app, and
  // nothing redacts it. One paste of the URL GitHub shows you for a private
  // repo would make a personal access token team-readable, permanently.
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps")[2];
  let seen: any;
  const repository = { createApp: async (input: any) => { seen = input; return { id: "app-1" }; } };

  await post({
    json: {
      teamId: "t1", name: "X", type: "static_web",
      gitRemoteUrl: "https://someone:ghp_0123456789abcdef@github.com/owner/private.git",
    },
    repository,
  });
  assert.equal(seen.gitRemoteUrl, "https://github.com/owner/private.git");
  assert.ok(!seen.gitRemoteUrl.includes("ghp_"), "no token survives the write");
});

test("stripUrlCredentials keeps the parts of a URL that are the address", () => {
  // http(s): all of the userinfo is a credential.
  assert.equal(
    stripUrlCredentials("https://ghp_secret@github.com/o/r.git"),
    "https://github.com/o/r.git",
  );
  assert.equal(
    stripUrlCredentials("http://u:p@git.internal:3000/o/r?ref=main#frag"),
    "http://git.internal:3000/o/r?ref=main#frag",
  );

  // ssh / git: `git@` IS the address; only a password would be a secret.
  assert.equal(
    stripUrlCredentials("ssh://git@github.com/o/r.git"),
    "ssh://git@github.com/o/r.git",
  );
  assert.equal(
    stripUrlCredentials("ssh://git:hunter2@github.com/o/r.git"),
    "ssh://git@github.com/o/r.git",
  );

  // scp-like has no scheme to reason about, and `git@` is load-bearing there too.
  assert.equal(
    stripUrlCredentials("git@github.com:owner/repo.git"),
    "git@github.com:owner/repo.git",
  );

  // Nothing to strip is left exactly as it was.
  for (const url of [
    "https://github.com/owner/repo.git",
    "git://example.com/repo.git",
  ]) {
    assert.equal(stripUrlCredentials(url), url);
  }
});

test("a password containing an @ does not cut the host off", () => {
  // Such a password should be percent-encoded, and git tolerates it when it is
  // not; splitting on the FIRST `@` would store `p@github.com` as the host.
  assert.equal(
    stripUrlCredentials("https://u:p@ss@github.com/o/r.git"),
    "https://github.com/o/r.git",
  );
});

test("POST /v1/apps rejects a gitRemoteUrl git would not treat as an address", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps")[2];
  const repository = { createApp: async () => ({ id: "app-1" }) };
  // `ext::` is a git transport helper that runs a command; a leading dash is
  // read by git as an option. Neither may reach the daemon's clone.
  for (const gitRemoteUrl of ["ext::sh -c whoami", "--upload-pack=x", "/etc/passwd", "file:///etc/passwd", 42]) {
    await assert.rejects(
      () => post({ json: { teamId: "t1", name: "X", type: "static_web", gitRemoteUrl }, repository }),
      (e) => (e as { statusCode?: number }).statusCode === 400,
      `accepted ${String(gitRemoteUrl)}`,
    );
  }
});

test("GET /v1/apps requires teamId", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const get = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps")[2];
  await assert.rejects(() => get({ query: new URLSearchParams(""), repository: {} }));
});

test("POST /v1/apps/:id/deploy returns 202 with deploy result", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps/:appId/deploy")[2];
  const result = { id: "app-1", fcStatus: "awaiting_build", ossObjectName: "apps/app-1/code.zip", deployToken: "tok", gitCommitSha: "abc1234" };
  let seenBody: unknown;
  const res = await handler({
    params: { appId: "app-1" },
    json: { gitCommitSha: "abc1234" },
    repository: { deployApp: async (_id, body) => { seenBody = body; return result; } },
  });
  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.body, result);
  assert.deepEqual(seenBody, { gitCommitSha: "abc1234" });
});

test("POST /v1/apps/:id/deploy forwards the explicit domain choice", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "POST", "/v1/apps/:appId/deploy")[2];
  for (const choice of [true, false]) {
    let seen: any;
    await handler({ params: { appId: "app-1" }, json: { useAppCodeDomain: choice },
      repository: { deployApp: async (_id, body) => { seen = body; return { id: "app-1" }; } } });
    assert.equal(seen.useAppCodeDomain, choice);
  }
});

test("POST /v1/apps/:id/deploy 404s when repo returns null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps/:appId/deploy")[2];
  await assert.rejects(() => handler({
    params: { appId: "x" },
    json: { gitCommitSha: "abc1234" },
    repository: { deployApp: async () => null },
  }));
});

test("POST /v1/apps/:id/deploy/finalize returns 200 with the app", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps/:appId/deploy/finalize")[2];
  const result = { id: "app-1", fcStatus: "live", fcEndpoint: "https://x.fcapp.run", gitCommitSha: "deadbeef" };
  let seenBody: unknown;
  const res = await handler({
    params: { appId: "app-1" },
    json: { gitCommitSha: "deadbeef", deployToken: "tok" },
    repository: { finalizeDeploy: async (_id, body) => { seenBody = body; return result; } },
  });
  assert.deepEqual(res.body, result);
  assert.deepEqual(seenBody, { gitCommitSha: "deadbeef", deployToken: "tok" });
});

test("POST /v1/apps/:id/deploy/finalize 404s when repo returns null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "POST" && r[1] === "/v1/apps/:appId/deploy/finalize")[2];
  await assert.rejects(() => handler({
    params: { appId: "x" },
    json: { gitCommitSha: "abc1234", deployToken: "tok" },
    repository: { finalizeDeploy: async () => null },
  }));
});

test("GET /v1/apps/:id/git-credential 404s when repo returns null (non-creator)", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/git-credential")[2];
  await assert.rejects(
    () => handler({ params: { appId: "app-1" }, repository: { getAppGitCredential: async () => null } }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

test("GET /v1/apps/:id/git-credential returns deploy key for creator", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/git-credential")[2];
  const cred = {
    remoteUrl: "https://gitea.example/tc-app-1.git",
    authKind: "deploy_key",
    privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
    deployKeyId: 9,
    expiresAt: "2026-08-27T02:30:00.000Z",
  };
  const res = await handler({
    params: { appId: "app-1" },
    repository: { getAppGitCredential: async () => cred },
  });
  assert.deepEqual(res.body, cred);
});

test("PUT /v1/apps/:id/git-credential refuses a body with no token before the repository sees it", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = findRoute(routes, "PUT", "/v1/apps/:appId/git-credential")[2];
  let reached = false;
  await assert.rejects(
    () =>
      handler({
        params: { appId: "app-1" },
        json: { username: "me" },
        repository: { setAppGitHttpsCredential: async () => { reached = true; return {}; } },
      }),
    (e) => (e as { statusCode?: number }).statusCode === 400,
  );
  assert.equal(reached, false);
});

test("PUT /v1/apps/:id/git-credential stores the parsed credential and answers with the app", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = findRoute(routes, "PUT", "/v1/apps/:appId/git-credential")[2];
  let stored: unknown = null;
  const row = { id: "app-1", gitAuthKind: "https_token" };
  const res = await handler({
    params: { appId: "app-1" },
    json: { token: " ghp_abc\n" },
    repository: {
      setAppGitHttpsCredential: async (_appId: string, input: unknown) => {
        stored = input;
        return row;
      },
    },
  });
  assert.deepEqual(stored, { username: "x-access-token", token: "ghp_abc" });
  assert.deepEqual(res.body, row);
});

test("PUT and DELETE /v1/apps/:id/git-credential 404 when the repository declines", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const cases = [
    ["PUT", { setAppGitHttpsCredential: async () => null }],
    ["DELETE", { clearAppGitHttpsCredential: async () => null }],
  ] as const;
  for (const [method, repository] of cases) {
    const handler = findRoute(routes, method, "/v1/apps/:appId/git-credential")[2];
    await assert.rejects(
      () => handler({ params: { appId: "app-1" }, json: { token: "t" }, repository }),
      (e) => (e as { statusCode?: number }).statusCode === 404,
      method,
    );
  }
});

test("GET /v1/apps/:id/git-head 404s when repo returns null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/git-head")[2];
  await assert.rejects(
    () =>
      handler({
        params: { appId: "app-1" },
        query: new URLSearchParams(""),
        repository: { getAppGitHead: async () => null },
      }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

test("GET /v1/apps/:id/git-head returns the head, and compares only when asked", async () => {
  // The compare costs a round trip to the forge, and the deploy path hits this
  // endpoint on every deploy while reading only `sha`.
  const { router, routes } = makeRouter();
  registerApps(router);
  registerAppGitRoutes(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/git-head")[2];
  const seen: unknown[] = [];
  const head = {
    sha: "abc123def456",
    branch: "main",
    deployedSha: "999888777666",
    undeployedCommits: 2,
  };
  const repository = {
    getAppGitHead: async (_id: string, opts: unknown) => {
      seen.push(opts);
      return head;
    },
  };

  const res = await handler({
    params: { appId: "app-1" },
    query: new URLSearchParams("compare=1"),
    repository,
  });
  assert.deepEqual(res.body, head);

  await handler({ params: { appId: "app-1" }, query: new URLSearchParams(""), repository });
  await handler({
    params: { appId: "app-1" },
    query: new URLSearchParams("compare=yes"),
    repository,
  });
  assert.deepEqual(seen, [{ compare: true }, { compare: false }, { compare: false }]);
});

test("GET /v1/apps/:id/custom-domain returns the domain with its records", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/custom-domain")[2];
  const view = { domain: "shop.example.org", verified: false, verifiedAt: null, dns: [{ type: "TXT" }] };
  const res = await handler({ params: { appId: "app-1" }, repository: { getAppCustomDomain: async () => view } });
  assert.deepEqual(res.body, view);
});

test("GET /v1/apps/:id/custom-domain 404s for a caller who may not change it", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/custom-domain")[2];
  await assert.rejects(
    () => handler({ params: { appId: "app-1" }, repository: { getAppCustomDomain: async () => null } }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

test("GET /v1/apps/:id/membership returns member verdict", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/membership")[2];
  const res = await handler({
    params: { appId: "app-1" },
    repository: { getAppMembership: async () => ({ member: true }) },
  });
  assert.deepEqual(res.body, { member: true });
});

test("GET /v1/apps/:id/membership 404s when repo returns null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/membership")[2];
  await assert.rejects(
    () => handler({ params: { appId: "missing" }, repository: { getAppMembership: async () => null } }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

test("PUT /v1/apps/:id/access/:memberId 404s when repo returns null (non-admin)", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "PUT" && r[1] === "/v1/apps/:appId/access/:memberId")[2];
  await assert.rejects(
    () => handler({
      params: { appId: "app-1", memberId: "member-2" },
      json: { permissionLevel: "write" },
      repository: { setAppAccess: async () => null },
    }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

test("GET /v1/apps/:id/access returns access rows", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/access")[2];
  const items = [{
    memberId: "member-2",
    permissionLevel: "write",
    grantedByMemberId: "actor-app-1",
    createdAt: "2026-08-27T00:00:00.000Z",
  }];
  const res = await handler({
    params: { appId: "app-1" },
    repository: { listAppAccess: async () => items },
  });
  assert.deepEqual(res.body, { items });
});

test("DELETE /v1/apps/:id/access/:memberId returns ok", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "DELETE" && r[1] === "/v1/apps/:appId/access/:memberId")[2];
  const res = await handler({
    params: { appId: "app-1", memberId: "member-2" },
    repository: { removeAppAccess: async () => true },
  });
  assert.deepEqual(res.body, { ok: true });
});

test("DELETE /v1/apps/:id returns ok when repo deletes", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "DELETE" && r[1] === "/v1/apps/:appId")[2];
  let seenId: string | undefined;
  const res = await handler({
    params: { appId: "app-1" },
    repository: { deleteApp: async (id) => { seenId = id; return true; } },
  });
  assert.deepEqual(res.body, { ok: true });
  assert.equal(seenId, "app-1");
});

test("DELETE /v1/apps/:id 404s when repo returns false", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "DELETE" && r[1] === "/v1/apps/:appId")[2];
  await assert.rejects(
    () => handler({ params: { appId: "missing" }, repository: { deleteApp: async () => false } }),
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});

// --- App logs route ---------------------------------------------------------

test("GET /v1/apps/:id/logs forwards the query and 404s on null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/logs")[2];
  let seen: any;
  const res = await handler({
    params: { appId: "app-1" },
    query: new URLSearchParams(
      "sinceMinutes=120&limit=50&kind=all&contains=user_sessions&requestId=req-A",
    ),
    repository: {
      getAppLogs: async (appId: string, query: any) => {
        seen = { appId, query };
        return { items: [], truncated: false };
      },
    },
  });
  assert.deepEqual(res.body, { items: [], truncated: false });
  assert.equal(seen.appId, "app-1");
  assert.deepEqual(seen.query, {
    sinceMinutes: "120",
    limit: "50",
    kind: "all",
    contains: "user_sessions",
    requestId: "req-A",
  });

  // Null is "you cannot see this app", which must be indistinguishable from it
  // not existing — the same contract the data browser routes hold to.
  await assert.rejects(
    () => handler({
      params: { appId: "x" },
      query: new URLSearchParams(""),
      repository: { getAppLogs: async () => null },
    }),
    (e: any) => e?.statusCode === 404,
  );
});

test("FC observability route forwards the window and filters without accepting a function target", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/fc-observability")[2];
  const query = new URLSearchParams("kind=invocations&from=2026-12-11T09:40:00Z&to=2026-12-11T09:45:00Z&requestId=req-1&functionName=another-app");
  const reply = await handler({
    params: { appId: "app-1" }, query,
    repository: {
      getAppFcObservability: async (id: string, args: Record<string, string>) => {
        assert.equal(id, "app-1");
        assert.equal(args.from, query.get("from"));
        assert.equal(args.to, query.get("to"));
        assert.equal(args.requestId, "req-1");
        assert.equal(args.functionName, undefined);
        return { status: "no_data", items: [] };
      },
    },
  });
  assert.deepEqual(reply.body, { status: "no_data", items: [] });
});

// --- App data browser routes ------------------------------------------------

const SQL_OPERATION_ID = "fb45ccec-3132-4c96-b683-e36f50fac890";

test("App SQL POST bounds the request body and never caches the response", async () => {
  const body = { operationId: SQL_OPERATION_ID, mode: "estimate", sql: "select id from items" };
  const result = { mode: "estimate", plan: [], elapsedMs: 1 };
  const app = new Hono();
  registerApps(createHonoRouterAdapter(app, {
    createRepository: () => ({
      runAppDataSql: async (appId: string, input: unknown) => {
        assert.equal(appId, "app-1");
        assert.deepEqual(input, body);
        return result;
      },
    }),
    createAuthRepository: () => ({}),
  }));
  const post = (body: string) => app.request("/v1/apps/app-1/data/sql", {
    method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json" },
    body,
  });
  const ok = await post(JSON.stringify(body));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await ok.json(), result);

  const large = await post(" ".repeat(110 * 1024));
  assert.equal(large.status, 413);
  assert.equal(large.headers.get("Cache-Control"), "no-store");
});

test("App SQL cancel returns 202 while the original request reports its outcome", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const [, , handler, options] = findRoute(routes, "POST", "/v1/apps/:appId/data/sql/:operationId/cancel");
  assert.equal(options.noStore, true);
  const res = await handler({
    params: { appId: "app-1", operationId: SQL_OPERATION_ID },
    repository: {
      cancelAppDataSql: async (appId: string, operationId: string) => {
        assert.equal(appId, "app-1");
        assert.equal(operationId, SQL_OPERATION_ID);
        return { accepted: true };
      },
    },
  });
  assert.deepEqual(res, { statusCode: 202, body: { accepted: true } });
  await assert.rejects(() => handler({
    params: { appId: "hidden", operationId: SQL_OPERATION_ID },
    repository: { cancelAppDataSql: async () => null },
  }), { statusCode: 404, code: "not_found" });
});

test("App table details load by table path without SQL", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const [, , handler, options] = findRoute(routes, "GET", "/v1/apps/:appId/data/tables/:table/details");
  assert.equal(options.noStore, true);
  const res = await handler({
    params: { appId: "app-1", table: "tasks%2Fnotes" },
    repository: {
      getAppDataTableDetails: async (appId: string, table: string) => {
        assert.equal(appId, "app-1");
        assert.equal(table, "tasks/notes");
        return { table: { name: table }, indexes: [] };
      },
    },
  });
  assert.deepEqual(res.body, { table: { name: "tasks/notes" }, indexes: [] });
});

test("GET /v1/apps/:id/data/tables forwards the app id and 404s on null", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/data/tables")[2];
  const res = await handler({
    params: { appId: "app-1" },
    query: new URLSearchParams(""),
    repository: { listAppDataTables: async (id: string) => ({ items: [{ name: `t-${id}` }] }) },
  });
  assert.deepEqual(res.body, { items: [{ name: "t-app-1" }] });

  await assert.rejects(
    () => handler({
      params: { appId: "x" },
      query: new URLSearchParams(""),
      repository: { listAppDataTables: async () => null },
    }),
    (e: any) => e?.statusCode === 404,
  );
});

test("GET .../rows forwards paging and filter params", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/data/tables/:table/rows")[2];
  let seen: any;
  await handler({
    params: { appId: "app-1", table: "items" },
    query: new URLSearchParams(
      "after=CURSOR&direction=desc&limit=25&filterColumn=note&filterOp=eq&filterValue=keep",
    ),
    repository: {
      readAppDataRows: async (appId: string, table: string, query: any) => {
        seen = { appId, table, query };
        return { rows: [] };
      },
    },
  });
  assert.equal(seen.appId, "app-1");
  assert.equal(seen.table, "items");
  assert.deepEqual(seen.query, {
    after: "CURSOR",
    direction: "desc",
    limit: "25",
    filterColumn: "note",
    filterOp: "eq",
    filterValue: "keep",
  });
});

test("GET .../rows decodes a table name that needed escaping", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find((r) => r[0] === "GET" && r[1] === "/v1/apps/:appId/data/tables/:table/rows")[2];
  let seenTable = "";
  await handler({
    params: { appId: "app-1", table: "my%20table" },
    query: new URLSearchParams(""),
    repository: { readAppDataRows: async (_a: string, table: string) => { seenTable = table; return { rows: [] }; } },
  });
  assert.equal(seenTable, "my table");
});

test("PATCH .../rows/:rowKey forwards the opaque key and body", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find(
    (r) => r[0] === "PATCH" && r[1] === "/v1/apps/:appId/data/tables/:table/rows/:rowKey",
  )[2];
  let seen: any;
  const res = await handler({
    params: { appId: "app-1", table: "items", rowKey: "WzJd" },
    json: { patch: { title: "x" } },
    repository: {
      updateAppDataRow: async (appId: string, table: string, rowKey: string, body: any) => {
        seen = { appId, table, rowKey, body };
        return { row: { id: 2 } };
      },
    },
  });
  assert.deepEqual(seen, {
    appId: "app-1", table: "items", rowKey: "WzJd", body: { patch: { title: "x" } },
  });
  assert.deepEqual(res.body, { row: { id: 2 } });
});

test("POST .../rows inserts through the repository and answers 201", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find(
    (r) => r[0] === "POST" && r[1] === "/v1/apps/:appId/data/tables/:table/rows",
  )[2];
  let seen: any;
  const res = await handler({
    params: { appId: "app-1", table: "items" },
    json: { values: { title: "new" } },
    repository: {
      insertAppDataRow: async (appId: string, table: string, body: any) => {
        seen = { appId, table, body };
        return { row: { id: 9, title: "new" } };
      },
    },
  });
  assert.deepEqual(seen, { appId: "app-1", table: "items", body: { values: { title: "new" } } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { row: { id: 9, title: "new" } });

  await assert.rejects(
    () => handler({
      params: { appId: "app-1", table: "items" },
      json: { values: {} },
      repository: { insertAppDataRow: async () => null },
    }),
    (e: any) => e?.statusCode === 404,
  );
});

test("DELETE .../rows/:rowKey 404s when the repo says the app is invisible", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = routes.find(
    (r) => r[0] === "DELETE" && r[1] === "/v1/apps/:appId/data/tables/:table/rows/:rowKey",
  )[2];
  const ok = await handler({
    params: { appId: "app-1", table: "items", rowKey: "WzJd" },
    repository: { deleteAppDataRow: async () => ({ ok: true }) },
  });
  assert.deepEqual(ok.body, { ok: true });

  await assert.rejects(
    () => handler({
      params: { appId: "app-1", table: "items", rowKey: "WzJd" },
      repository: { deleteAppDataRow: async () => null },
    }),
    (e: any) => e?.statusCode === 404,
  );
});

// --- File storage routes (design 2026-09-09-app-storage-design) ---

test("storage routes answer 404 when the repository declines", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const repository = {
    listAppFiles: async () => null,
    getAppStorageUsage: async () => null,
    purgeAppFiles: async () => null,
  };
  for (const [method, path] of [
    ["GET", "/v1/apps/:appId/storage/objects"],
    ["GET", "/v1/apps/:appId/storage/usage"],
    ["POST", "/v1/apps/:appId/storage/purge"],
  ]) {
    const handler = findRoute(routes, method, path)[2];
    await assert.rejects(
      handler({ params: { appId: "a1" }, query: new URLSearchParams(), json: {}, repository }),
      /not found/,
      `${method} ${path} must 404, not leak a tier`,
    );
  }
});

test("a file path is decoded from base64url before it reaches the repository", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  let seen;
  const repository = {
    deleteAppFile: async (_appId, path) => {
      seen = path;
      return { ok: true };
    },
  };
  const del = findRoute(routes, "DELETE", "/v1/apps/:appId/storage/objects/:key")[2];
  // A path with a slash and a non-ASCII name: the two things a raw segment
  // cannot carry.
  const path = "reports/2026/季度.csv";
  await del({ params: { appId: "a1", key: b64url(path) }, repository });
  assert.equal(seen, path);
});

test("sign-upload requires a path", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = findRoute(routes, "POST", "/v1/apps/:appId/storage/sign-upload")[2];
  await assert.rejects(
    post({ params: { appId: "a1" }, json: {}, repository: {} }),
    /path/,
  );
});

test("quota accepts a number or null, and nothing else", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const put = findRoute(routes, "PUT", "/v1/apps/:appId/storage/quota")[2];
  const seen = [];
  const repository = {
    setAppStorageQuota: async (_id, q) => {
      seen.push(q);
      return { quotaBytes: q };
    },
  };
  await put({ params: { appId: "a1" }, json: { quotaBytes: 1024 }, repository });
  await put({ params: { appId: "a1" }, json: { quotaBytes: null }, repository });
  assert.deepEqual(seen, [1024, null]);
  await assert.rejects(
    put({ params: { appId: "a1" }, json: { quotaBytes: "1024" }, repository }),
    /quotaBytes/,
    "a string would silently become NaN downstream",
  );
});

test("only the machine routes are registered outside the user JWT", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const nonBearer = routes
    .filter((r) => r[3] && r[3].auth && r[3].auth !== "bearer")
    .map((r) => [r[1], r[3].auth])
    .sort();
  // An exhaustive list, not a count: every entry here is a route a person's
  // token does not guard, so adding one has to be a deliberate edit of this
  // test rather than a number quietly going up.
  assert.deepEqual(nonBearer, [
    // The heartbeat that fires scheduled tasks. Shared secret, no user.
    ["/v1/internal/app-cron/tick", "cron-tick"],
    // The deployed app fetching its own storage credentials.
    ["/v1/apps/:appId/storage/sts", "app-token"],
    ["/v1/apps/:appId/environments/:appEnvironmentId/storage/sts", "app-token"],
    ["/v1/apps/:appId/environments/:appEnvironmentId/server-actions", "app-token"],
    ["/v1/apps/:appId/environments/:appEnvironmentId/server-actions/:actionId", "app-token"],
    // The deployed app posting and reading its server actions (spec 2026-11-29 §11).
    ["/v1/apps/:appId/server-actions", "app-token"],
    ["/v1/apps/:appId/server-actions/:actionId", "app-token"],
  ].sort());
});

test("STS refuses a request with no bearer, and cannot tell a bad token from an unknown app", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const sts = findRoute(routes, "POST", "/v1/apps/:appId/storage/sts")[2];
  const repository = { mintAppStorageCredentials: async () => null };

  await assert.rejects(
    sts({ params: { appId: "a1" }, getHeader: () => undefined, repository }),
    /token required/,
  );
  await assert.rejects(
    sts({ params: { appId: "a1" }, getHeader: () => "Bearer wrong", repository }),
    /not valid/,
    "a wrong token and an unknown app must produce the same answer",
  );
});

test("STS returns the credentials and nothing about the token", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const sts = findRoute(routes, "POST", "/v1/apps/:appId/storage/sts")[2];
  let seenToken;
  const credentials = {
    accessKeyId: "STS.ak",
    accessKeySecret: "STS.sk",
    securityToken: "tok",
    expiration: "2026-09-09T01:00:00Z",
    bucket: "teamclu-app",
    prefix: "app-files/a1/",
    region: "cn-shenzhen",
    endpoint: "https://oss-cn-shenzhen.aliyuncs.com",
  };
  const repository = {
    mintAppStorageCredentials: async (_id, token) => {
      seenToken = token;
      return { credentials };
    },
  };
  const res = await sts({
    params: { appId: "a1" },
    getHeader: (h) => (h === "authorization" ? "Bearer  s3cret " : undefined),
    repository,
  });
  assert.equal(seenToken, "s3cret", "the bearer is trimmed before comparison");
  assert.deepEqual(res.body, credentials);
});

// --- scheduled tasks --------------------------------------------------------

test("cron routes 404 when the repository declines", async () => {
  // Null from the repo means "not visible, or not yours" and must be
  // indistinguishable from "no such app", like every other app route.
  const { router, routes } = makeRouter();
  registerApps(router);
  const repository = {
    listAppCronJobs: async () => null,
    createAppCronJob: async () => null,
    updateAppCronJob: async () => null,
    deleteAppCronJob: async () => false,
    runAppCronJobNow: async () => null,
    listAppCronRuns: async () => null,
  };
  const params = { appId: "a1", jobId: "j1" };
  const calls: Array<Promise<unknown>> = [
    findRoute(routes, "GET", "/v1/apps/:appId/cron-jobs")[2]({ params, repository }),
    findRoute(routes, "POST", "/v1/apps/:appId/cron-jobs")[2]({
      params, json: { name: "n", schedule: "0 9 * * *" }, repository,
    }),
    findRoute(routes, "PATCH", "/v1/apps/:appId/cron-jobs/:jobId")[2]({ params, json: {}, repository }),
    findRoute(routes, "DELETE", "/v1/apps/:appId/cron-jobs/:jobId")[2]({ params, repository }),
    findRoute(routes, "POST", "/v1/apps/:appId/cron-jobs/:jobId/run")[2]({ params, repository }),
    findRoute(routes, "GET", "/v1/apps/:appId/cron-jobs/:jobId/runs")[2]({
      params, query: new URLSearchParams(""), repository,
    }),
  ];
  for (const call of calls) {
    await assert.rejects(call, (e: any) => e.statusCode === 404);
  }
});

test("an empty task list is a 200, not a 404", async () => {
  // `[]` and `null` mean different things here — no tasks vs. no access — and
  // collapsing them would make an app with nothing scheduled look missing.
  const { router, routes } = makeRouter();
  registerApps(router);
  const get = findRoute(routes, "GET", "/v1/apps/:appId/cron-jobs")[2];
  const res = await get({ params: { appId: "a1" }, repository: { listAppCronJobs: async () => [] } });
  assert.deepEqual(res.body, { items: [] });
});

test("creating a task needs a name and a schedule, and answers 201", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = findRoute(routes, "POST", "/v1/apps/:appId/cron-jobs")[2];
  const repository = { createAppCronJob: async (_id: string, body: any) => ({ id: "j1", ...body }) };

  const res = await post({
    params: { appId: "a1" },
    json: { name: "daily", schedule: "0 9 * * *" },
    repository,
  });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.id, "j1");

  for (const json of [{ schedule: "0 9 * * *" }, { name: "daily" }, {}]) {
    await assert.rejects(
      post({ params: { appId: "a1" }, json, repository }),
      (e: any) => e.statusCode === 400,
    );
  }
});

test("the run-history limit is passed through, and defaults without one", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const get = findRoute(routes, "GET", "/v1/apps/:appId/cron-jobs/:jobId/runs")[2];
  const seen: unknown[] = [];
  const repository = {
    listAppCronRuns: async (_a: string, _j: string, limit: number) => {
      seen.push(limit);
      return [];
    },
  };
  await get({ params: { appId: "a1", jobId: "j1" }, query: new URLSearchParams("limit=5"), repository });
  await get({ params: { appId: "a1", jobId: "j1" }, query: new URLSearchParams(""), repository });
  assert.deepEqual(seen, [5, 20]);
});

// --- environment ------------------------------------------------------------

test("env routes 404 when the repository declines", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const repository = {
    listAppEnv: async () => null,
    putAppEnv: async () => null,
    deleteAppEnv: async () => false,
  };
  const params = { appId: "a1", key: "STRIPE_KEY" };
  await assert.rejects(
    findRoute(routes, "GET", "/v1/apps/:appId/env")[2]({ params, repository }),
    (e: any) => e.statusCode === 404,
  );
  await assert.rejects(
    findRoute(routes, "PUT", "/v1/apps/:appId/env/:key")[2]({ params, json: { value: "x" }, repository }),
    (e: any) => e.statusCode === 404,
  );
  await assert.rejects(
    findRoute(routes, "DELETE", "/v1/apps/:appId/env/:key")[2]({ params, repository }),
    (e: any) => e.statusCode === 404,
  );
});

test("an env value may be empty, but not missing", async () => {
  // "" is a variable someone deliberately set to nothing; undefined is a
  // malformed request. A truthiness check would conflate them and reject the
  // first, which is a legitimate thing to want.
  const { router, routes } = makeRouter();
  registerApps(router);
  const seen: unknown[] = [];
  const repository = {
    putAppEnv: async (_a: string, _k: string, body: any) => {
      seen.push(body.value);
      return { key: "K", isSecret: false, value: body.value, updatedAt: "x" };
    },
  };
  const params = { appId: "a1", key: "K" };

  await findRoute(routes, "PUT", "/v1/apps/:appId/env/:key")[2]({ params, json: { value: "" }, repository });
  assert.deepEqual(seen, [""]);

  for (const json of [{}, { value: null }, { value: 1 }, { isSecret: true }]) {
    await assert.rejects(
      findRoute(routes, "PUT", "/v1/apps/:appId/env/:key")[2]({ params, json, repository }),
      (e: any) => e.statusCode === 400,
      `accepted ${JSON.stringify(json)}`,
    );
  }
});

test("the env list is passed through with its canWrite flag", async () => {
  // The client learns what it may do from the same response that tells it what
  // exists — no second request, and no way for the two to disagree.
  const { router, routes } = makeRouter();
  registerApps(router);
  const out = { items: [{ key: "K", isSecret: true, value: null, updatedAt: "x" }], canWrite: false };
  const res = await findRoute(routes, "GET", "/v1/apps/:appId/env")[2]({
    params: { appId: "a1" },
    repository: { listAppEnv: async () => out },
  });
  assert.deepEqual(res.body, out);
});

test("an empty env is a 200, not a 404", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const res = await findRoute(routes, "GET", "/v1/apps/:appId/env")[2]({
    params: { appId: "a1" },
    repository: { listAppEnv: async () => ({ items: [], canWrite: true }) },
  });
  assert.deepEqual(res.body, { items: [], canWrite: true });
});

test("the object listing's limit ceiling is 100, and it rejects rather than clamps", async () => {
  // The client picks its own page size and the mocked backend in its tests
  // cannot refuse one — so the ceiling is pinned here, on the side that owns it.
  // A silent clamp would be worse: the caller would page forever believing it
  // asked for more.
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/storage/objects")[2];
  const repository = { listAppFiles: async () => ({ items: [], folders: [], nextCursor: null, canWrite: true }) };

  await handler({
    params: { appId: "a1" },
    query: new URLSearchParams("limit=100&delimiter=/"),
    repository,
  });

  await assert.rejects(
    handler({ params: { appId: "a1" }, query: new URLSearchParams("limit=101"), repository }),
    (e: any) => e.statusCode === 400 && /1 to 100/.test(e.message),
  );
});

test("the delimiter reaches the repository verbatim, or not at all", async () => {
  // `delimiter=/` is what makes the listing one level deep; dropping it silently
  // turns a browser into every key in the app.
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/storage/objects")[2];
  const seen: unknown[] = [];
  const repository = {
    listAppFiles: async (_id: string, q: any) => {
      seen.push(q.delimiter);
      return { items: [], folders: [], nextCursor: null, canWrite: true };
    },
  };

  await handler({ params: { appId: "a1" }, query: new URLSearchParams("delimiter=/"), repository });
  await handler({ params: { appId: "a1" }, query: new URLSearchParams(""), repository });
  assert.deepEqual(seen, ["/", null]);
});

test("deleting a folder requires a prefix and reports the count", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "DELETE", "/v1/apps/:appId/storage/folder")[2];
  const seen: unknown[] = [];
  const repository = {
    deleteAppFolder: async (_id: string, prefix: string) => {
      seen.push(prefix);
      return { deleted: 12 };
    },
  };

  const res = await handler({
    params: { appId: "a1" },
    query: new URLSearchParams("prefix=resumes/"),
    repository,
  });
  assert.deepEqual(res.body, { deleted: 12 });
  assert.deepEqual(seen, ["resumes/"]);

  // The repository is what refuses an empty prefix (it is the whole app); the
  // route must still forward it rather than defaulting to something.
  await handler({ params: { appId: "a1" }, query: new URLSearchParams(""), repository });
  assert.deepEqual(seen, ["resumes/", ""]);
});


test("GET /v1/apps/:appId/runtime-info serves the platform's own facts", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/runtime-info")[2];
  const facts = { region: "cn-shenzhen", target: { os: "linux", arch: "x86_64" }, gotchas: ["x"] };
  const res = await handler({
    params: { appId: "app-1" },
    repository: { getAppRuntimeInfo: async (id) => (id === "app-1" ? facts : null) },
  });
  assert.deepEqual(res.body, facts);
});

test("GET /v1/apps/:appId/runtime-info hides an app the caller cannot see", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/runtime-info")[2];
  await assert.rejects(
    () => handler({ params: { appId: "nope" }, repository: { getAppRuntimeInfo: async () => null } }),
    (e: any) => String(e?.message ?? e).includes("not found"),
  );
});

test("GET runtime-info forwards a validated language filter", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/runtime-info")[2];
  let seen: unknown;
  await handler({ params: { appId: "a1" }, query: new URLSearchParams("language=java"), repository: {
    getAppRuntimeInfo: async (_id: string, language: string) => { seen = language; return {}; },
  } });
  assert.equal(seen, "java");
  await assert.rejects(() => handler({ params: { appId: "a1" }, query: new URLSearchParams("language=ruby"), repository: {
    getAppRuntimeInfo: async () => { throw new Error("must not call repository"); },
  } }), (e: any) => e?.statusCode === 400);
});


test("GET auth-info preserves response and catalog failures", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "GET", "/v1/apps/:appId/auth-info")[2];
  const info = { appId: "app 1", roles: [{ code: "reviewer" }] };
  assert.deepEqual(await handler({params: {appId: "app%201"}, repository: {getAppAuthInfo: async (id) => { assert.equal(id, "app 1"); return info; }}}), {body: info});
  const denied = Object.assign(new Error("catalog forbidden"), {statusCode: 403});
  await assert.rejects(handler({params: {appId: "app"}, repository: {getAppAuthInfo: async () => {throw denied;}}}), (e) => e === denied);
});

test('POST undeploy accepts an operation but never claims completion for 202',async()=>{
 const {router,routes}=makeRouter();registerApps(router);
 const handler=findRoute(routes,'POST','/v1/apps/:appId/undeploy')[2];
 const operation={id:'op-1',status:'pending'};
 const out=await handler({params:{appId:'app-1'},repository:{undeployApp:async()=>({app:{id:'app-1'},operation})}});
 assert.equal(out.statusCode,202);assert.deepEqual(out.body.operation,operation);
 await assert.rejects(handler({params:{appId:'hidden'},repository:{undeployApp:async()=>null}}),(e:any)=>e.statusCode===404);
 const done=await handler({params:{appId:'app-1'},repository:{undeployApp:async()=>({app:{id:'app-1'},operation:{...operation,status:'succeeded'}})}});
 assert.equal(done.statusCode,200);
});

test('authenticated heartbeat runs persistent cleanup with raw service client and no repository',async()=>{
 const {router,routes}=makeRouter();const tables:string[]=[];
 const client:any={rpc:async(name:string)=>{if(name==='due_environment_cron'||name==='environment_maintenance'){tables.push(name);return {data:[],error:null}}assert.equal(name,'report_expired_app_undeploy_calls');return {data:null,error:null}},from:(table:string)=>{tables.push(table);const q:any={then:(resolve:any)=>resolve({data:[],error:null})};for(const key of ['select','eq','in','order','limit','not','lte','delete','lt'])q[key]=()=>q;return q;}};
 const deployKeys = { scanned: 1, revoked: 1, failed: 0 };
 registerApps(router,{
   createServiceRoleClient:()=>client,
   makeAppUndeployDeps:()=>({}),
   forgeHeartbeat: makeForgeHeartbeat({ deployKeySweep: async (actual: unknown)=>{assert.equal(actual,client);return deployKeys;} }),
 });
 const tick=findRoute(routes,'POST','/v1/internal/app-cron/tick');assert.equal(tick[3].auth,'cron-tick');
 const result=await tick[2]({repository:undefined});
 assert.equal(result.body.cleanup.processed,0);assert.ok(tables.includes('app_lifecycle_operations'));assert.ok(tables.includes('due_environment_cron'));assert.ok(tables.includes('environment_maintenance'));
 assert.deepEqual(result.body.deployKeys, deployKeys);
});

// ── An app's main session and visitor actions (spec 2026-11-29) ────────────

test("GET /agent answers 404 for an app without a main session", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  await assert.rejects(
    findRoute(routes, "GET", "/v1/apps/:appId/agent")[2]({
      params: { appId: "app-1" },
      repository: { getAppMainSession: async () => null },
    }),
    (err: any) => err.statusCode === 404,
  );
});

test("PUT /agent requires a session and an agent, and passes the worktree", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const handler = findRoute(routes, "PUT", "/v1/apps/:appId/agent")[2];
  let seen: any;
  const repository = { enableAppMainSession: async (id: string, input: any) => { seen = { id, input }; return { appId: id }; } };
  await assert.rejects(handler({ params: { appId: "app-1" }, json: { agentActorId: "a" }, repository }),
    (err: any) => err.statusCode === 400);
  await handler({ params: { appId: "app-1" }, json: { sessionId: "s", agentActorId: "a", worktreePath: "/w" }, repository });
  assert.deepEqual(seen, { id: "app-1", input: { sessionId: "s", agentActorId: "a", worktreePath: "/w" } });
});

test("GET /actions forwards status and limit", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  let seen: any;
  const out = await findRoute(routes, "GET", "/v1/apps/:appId/actions")[2]({
    params: { appId: "app-1" },
    query: new URLSearchParams("status=queued&limit=5"),
    repository: { listAppActions: async (id: string, opts: any) => { seen = { id, opts }; return { items: [] }; } },
  });
  assert.deepEqual(seen, { id: "app-1", opts: { status: "queued", limit: 5 } });
  assert.deepEqual(out.body, { items: [] });
});

test("POST /actions/:id/ack forwards the answer", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  let seen: any;
  await findRoute(routes, "POST", "/v1/apps/:appId/actions/:actionId/ack")[2]({
    params: { appId: "app-1", actionId: "act-1" },
    json: { status: "done", reply: "好了", result: { n: 1 } },
    repository: { ackAppAction: async (id: string, actionId: string, input: any) => { seen = { id, actionId, input }; return {}; } },
  });
  assert.deepEqual(seen, { id: "app-1", actionId: "act-1", input: { status: "done", reply: "好了", result: { n: 1 } } });
});

// --- server actions (spec 2026-11-29 §11) ---------------------------------

test("server actions need the app's token, trimmed, and hand the body to the repository", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = findRoute(routes, "POST", "/v1/apps/:appId/server-actions")[2];
  let seen: any;
  const repository = {
    postAppServerAction: async (id: string, token: string, body: any) => {
      seen = { id, token, body };
      return { outcome: "created", action: { id: "x1", status: "queued" } };
    },
  };
  await assert.rejects(
    post({ params: { appId: "sa-1" }, getHeader: () => undefined, json: {}, repository }),
    (err: any) => err.statusCode === 401,
  );
  const res = await post({
    params: { appId: "sa-1" },
    getHeader: (h: string) => (h === "authorization" ? "Bearer  t0k " : undefined),
    json: { name: "resume.evaluate", clientId: "application-1", data: { id: 1 } },
    repository,
  });
  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.body, { id: "x1", status: "queued" });
  assert.equal(seen.token, "t0k");
  assert.equal(seen.body.name, "resume.evaluate");
});

test("server action outcomes map to their answers", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = findRoute(routes, "POST", "/v1/apps/:appId/server-actions")[2];
  const cases: Array<[string, number, string]> = [
    ["server_actions_off", 403, "server_actions_off"],
    ["no_main_session", 409, "no_main_session"],
    ["agent_disabled", 409, "agent_disabled"],
    ["daily_cap", 429, "daily_cap"],
  ];
  for (const [outcome, status, code] of cases) {
    const repository = { postAppServerAction: async () => ({ outcome, action: null }) };
    await assert.rejects(
      post({ params: { appId: `sa-${outcome}` }, getHeader: () => "Bearer t", json: { name: "a" }, repository }),
      (err: any) => err.statusCode === status && err.code === code,
      outcome,
    );
  }
  const dup = await post({
    params: { appId: "sa-dup" },
    getHeader: () => "Bearer t",
    json: { name: "a" },
    repository: { postAppServerAction: async () => ({ outcome: "duplicate", action: { id: "x1", status: "done" } }) },
  });
  assert.equal(dup.statusCode, 202, "a repeat answers with the first action");
});

test("server actions are rate-limited per app", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const post = findRoute(routes, "POST", "/v1/apps/:appId/server-actions")[2];
  const repository = { postAppServerAction: async () => ({ outcome: "created", action: { id: "x", status: "queued" } }) };
  const call = () => post({ params: { appId: "sa-burst" }, getHeader: () => "Bearer t", json: { name: "a" }, repository });
  for (let i = 0; i < 60; i++) await call();
  await assert.rejects(call(), (err: any) => err.statusCode === 429 && err.code === "rate_limited");
});

test("reading a server action needs the token and a uuid", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const get = findRoute(routes, "GET", "/v1/apps/:appId/server-actions/:actionId")[2];
  const repository = { getAppServerAction: async () => ({ id: "x", status: "done", reply: "ok" }) };
  await assert.rejects(
    get({ params: { appId: "a", actionId: "not-a-uuid" }, getHeader: () => "Bearer t", repository }),
    (err: any) => err.statusCode === 404,
  );
  const res = await get({
    params: { appId: "a", actionId: "00000000-0000-0000-0000-000000000001" },
    getHeader: () => "Bearer t",
    repository,
  });
  assert.equal(res.body.reply, "ok");
  await assert.rejects(
    get({
      params: { appId: "a", actionId: "00000000-0000-0000-0000-000000000001" },
      getHeader: () => "Bearer t",
      repository: { getAppServerAction: async () => null },
    }),
    (err: any) => err.statusCode === 404,
  );
});

test("PUT /agent/server-actions needs a boolean", async () => {
  const { router, routes } = makeRouter();
  registerApps(router);
  const put = findRoute(routes, "PUT", "/v1/apps/:appId/agent/server-actions")[2];
  let seen: any;
  const repository = { setAppServerActions: async (id: string, on: boolean) => { seen = { id, on }; return { appId: id }; } };
  await assert.rejects(put({ params: { appId: "a" }, json: { enabled: "yes" }, repository }), (err: any) => err.statusCode === 400);
  await put({ params: { appId: "a" }, json: { enabled: true }, repository });
  assert.deepEqual(seen, { id: "a", on: true });
});
