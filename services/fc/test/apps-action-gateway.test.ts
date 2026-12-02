import assert from "node:assert/strict";
import test from "node:test";
import { APP_COOKIE, APP_AUTH_CALLBACK_PATH, __resetSpentCodes, mintAppSession, mintAuthCode } from "../src/lib/apps-auth-session.js";
import { applyAuthGate } from "../src/lib/apps-auth-gate.js";
import {
  ACTION_PATH,
  SDK_PATH,
  handleActionGateway,
  isActionGatewayPath,
  type ActionGatewayApp,
  type ActionGatewayDeps,
  type AppActionsHook,
  type PostedAction,
} from "../src/lib/apps-action-gateway.js";
import { makeAppActionsHook, makeActionLoginReader, withActionLogin } from "../src/lib/app-main-session/index.js";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const ORIGIN = "https://report-11111111.apps.example.com";
const ACTION_ID = "99999999-8888-7777-6666-555555555555";

const ENV = {
  APPS_AUTH_SESSION_SECRET: "apps-gate-test-secret-at-least-32-characters",
  APPS_PUBLIC_DOMAIN: "apps.example.com",
  LOGIN_DOMAIN: "login.example.com",
};

async function withEnv(body: () => Promise<void>): Promise<void> {
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(ENV)) {
    previous[k] = process.env[k];
    process.env[k] = v;
  }
  __resetSpentCodes();
  try {
    await body();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const app = (over: Partial<ActionGatewayApp> = {}): ActionGatewayApp => ({
  id: APP_ID,
  slug: "report",
  orgId: "org-a",
  authMode: "none",
  authAudience: null,
  authScope: null,
  authRules: null,
  actionLogin: true,
  ...over,
});

function recordingHook(over: Partial<AppActionsHook> = {}) {
  const posted: PostedAction[] = [];
  const hook: AppActionsHook = {
    async post(action) {
      posted.push(action);
      return { outcome: "created", action: { id: ACTION_ID, status: "queued" } };
    },
    async get(_appId, actionId, userId) {
      return actionId === ACTION_ID && userId === "visitor-1" ? { id: ACTION_ID, status: "done", reply: "好了" } : null;
    },
    ...over,
  };
  return { hook, posted };
}

function deps(hook: AppActionsHook | undefined, over: Partial<ActionGatewayDeps> = {}): ActionGatewayDeps {
  return {
    resolveRoleIdentities: async () => [],
    resolveVisitorRoles: async () => [],
    actions: hook,
    rateLimited: () => false,
    ...over,
  };
}

async function cookieFor(userId = "visitor-1", email = "v@example.com"): Promise<string> {
  const s = await mintAppSession({ sub: userId, email, appId: APP_ID });
  return `${APP_COOKIE}=${s.token}`;
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${ACTION_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-teamclu-action": "1", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

test("action gateway: only its exact paths are claimed", () => {
  assert.equal(isActionGatewayPath(ACTION_PATH), true);
  assert.equal(isActionGatewayPath(`${ACTION_PATH}/abc`), true);
  assert.equal(isActionGatewayPath(SDK_PATH), true);
  assert.equal(isActionGatewayPath("/__teamclu/state"), false);
  assert.equal(isActionGatewayPath("/__teamclu/actions"), false);
  assert.equal(isActionGatewayPath("/api/action"), false);
});

test("action gateway: serves the SDK without asking who is there", async () => {
  await withEnv(async () => {
    const res = await handleActionGateway(new Request(`${ORIGIN}${SDK_PATH}`), app(), deps(undefined));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /javascript/);
    assert.match(await res.text(), /teamclu app actions SDK/);
  });
});

test("action gateway: refuses a request without the SDK header or from another origin", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const cookie = await cookieFor();
    const noHeader = await handleActionGateway(
      post({ name: "go", clientId: "c1" }, { cookie, "x-teamclu-action": "" }), app(), deps(hook));
    assert.equal(noHeader.status, 403);
    const foreign = await handleActionGateway(
      post({ name: "go", clientId: "c1" }, { cookie, origin: "https://evil.example.org" }), app(), deps(hook));
    assert.equal(foreign.status, 403);
    assert.equal(posted.length, 0);
  });
});

test("action gateway: a public app's action without a session asks the visitor to sign in", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const res = await handleActionGateway(post({ name: "go", clientId: "c1", page: "/ledger?m=11" }), app(), deps(hook));
    assert.equal(res.status, 401);
    const body: any = await res.json();
    assert.equal(body.error.code, "login_required");
    const login = new URL(body.error.loginUrl);
    assert.equal(login.host, "login.example.com");
    assert.equal(login.searchParams.get("next"), "/ledger?m=11");
    assert.equal(posted.length, 0);
  });
});

test("action gateway: posts the action as the cookie's visitor, ignoring who the body claims", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const res = await handleActionGateway(
      post(
        { name: "reconcile", clientId: "c1", data: { month: "2026-11" }, userId: "someone-else", gestureAgeMs: 120.6 },
        { cookie: await cookieFor() },
      ),
      app(),
      deps(hook),
    );
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id: ACTION_ID, status: "queued" });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].userId, "visitor-1");
    assert.equal(posted[0].userEmail, "v@example.com");
    assert.deepEqual(posted[0].data, { month: "2026-11" });
    assert.equal(posted[0].gestureAgeMs, 121);
  });
});

test("action gateway: validates the body", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const cookie = await cookieFor();
    const badName = await handleActionGateway(post({ name: "Go Now", clientId: "c1" }, { cookie }), app(), deps(hook));
    assert.equal(badName.status, 400);
    const badClient = await handleActionGateway(post({ name: "go", clientId: "has space" }, { cookie }), app(), deps(hook));
    assert.equal(badClient.status, 400);
    const big = await handleActionGateway(
      post({ name: "go", clientId: "c1", data: "x".repeat(70 * 1024) }, { cookie }), app(), deps(hook));
    assert.equal(big.status, 400);
    assert.equal(posted.length, 0);
  });
});

test("action gateway: maps the hook's refusals", async () => {
  await withEnv(async () => {
    const cookie = await cookieFor();
    for (const [outcome, status, code] of [
      ["no_main_session", 409, "no_main_session"],
      ["agent_disabled", 409, "agent_disabled"],
      ["daily_cap", 429, "daily_cap"],
    ] as const) {
      const { hook } = recordingHook({ async post() { return { outcome, action: null }; } });
      const res = await handleActionGateway(post({ name: "go", clientId: "c1" }, { cookie }), app(), deps(hook));
      assert.equal(res.status, status, outcome);
      assert.equal(((await res.json()) as any).error.code, code);
    }
  });
});

test("action gateway: rate-limits per visitor", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const keys: string[] = [];
    const res = await handleActionGateway(
      post({ name: "go", clientId: "c1" }, { cookie: await cookieFor() }),
      app(),
      deps(hook, { rateLimited: (key) => { keys.push(key); return true; } }),
    );
    assert.equal(res.status, 429);
    assert.deepEqual(keys, [`app-action:${APP_ID}:visitor-1`]);
    assert.equal(posted.length, 0);
  });
});

test("action gateway: a walled app admits by the page's policy", async () => {
  await withEnv(async () => {
    const { hook, posted } = recordingHook();
    const walled = app({
      authMode: "platform",
      authScope: "all",
      authRules: [{ path: "/staff", auth: "required", roles: ["staff"] }],
    });
    const staffOnly = deps(hook, {
      resolveRoleIdentities: async () => ["identity-1"],
      resolveVisitorRoles: async () => ["member"],
    });
    const denied = await handleActionGateway(
      post({ name: "approve", clientId: "c1", page: "/staff/review" }, { cookie: await cookieFor() }), walled, staffOnly);
    assert.equal(denied.status, 403);
    const allowed = await handleActionGateway(
      post({ name: "approve", clientId: "c2", page: "/staff/review" }, { cookie: await cookieFor() }),
      walled,
      { ...staffOnly, resolveVisitorRoles: async () => ["staff"] },
    );
    assert.equal(allowed.status, 202);
    assert.equal(posted.length, 1);
  });
});

test("action gateway: a visitor reads their own action and nobody else's", async () => {
  await withEnv(async () => {
    const { hook } = recordingHook();
    const get = (cookie: string, id = ACTION_ID) =>
      handleActionGateway(
        new Request(`${ORIGIN}${ACTION_PATH}/${id}`, { headers: { cookie, "x-teamclu-action": "1" } }),
        app(),
        deps(hook),
      );
    const mine = await get(await cookieFor());
    assert.equal(mine.status, 200);
    assert.equal(((await mine.json()) as any).reply, "好了");
    assert.equal((await get(await cookieFor("visitor-2"))).status, 404);
    assert.equal((await get(await cookieFor(), "not-a-uuid")).status, 404);
  });
});

test("action gateway: without a hook the action path is absent", async () => {
  await withEnv(async () => {
    const res = await handleActionGateway(post({ name: "go", clientId: "c1" }, { cookie: await cookieFor() }), app(), deps(undefined));
    assert.equal(res.status, 404);
  });
});

test("login wall: a public app that takes actions mints a session at its callback", async () => {
  await withEnv(async () => {
    const { token: code } = await mintAuthCode({ sub: "visitor-1", email: "v@example.com", appId: APP_ID, redirect: ORIGIN });
    const req = new Request(`${ORIGIN}${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(code)}&next=%2Fledger`);
    const gateDeps = { resolveRoleIdentities: async () => [], resolveVisitorRoles: async () => [] };
    const withActions = await applyAuthGate(req, app(), gateDeps);
    assert.equal(withActions.response?.status, 302);
    assert.match(withActions.response?.headers.get("set-cookie") ?? "", new RegExp(APP_COOKIE));

    const plain = await applyAuthGate(
      new Request(`${ORIGIN}${APP_AUTH_CALLBACK_PATH}?code=x&next=%2F`),
      app({ actionLogin: false }),
      gateDeps,
    );
    assert.equal(plain.response?.status, 302);
    assert.equal(plain.response?.headers.get("set-cookie"), null, "an app without actions still sets no cookie");
  });
});

test("actions hook: posts through the database and wakes the agent only for a new action", async () => {
  const calls: any[] = [];
  const published: any[] = [];
  let answer: any = { outcome: "created", action: { id: ACTION_ID, status: "queued" }, message: { id: "m1", session_id: "s1" } };
  const hook = makeAppActionsHook({
    getClient: () => ({ rpc: async (fn: string, args: any) => { calls.push({ fn, args }); return { data: [answer], error: null }; } }),
    publishInbox: async (m) => { published.push(m); },
  });
  const action: PostedAction = {
    appId: APP_ID, userId: "visitor-1", userEmail: "v@example.com", name: "go", data: { a: 1 },
    clientId: "c1", page: "/", pageRevision: null, gestureAgeMs: 5,
  };
  assert.deepEqual(await hook.post(action), { outcome: "created", action: { id: ACTION_ID, status: "queued" } });
  assert.equal(calls[0].fn, "post_app_action");
  assert.equal(calls[0].args.p_user_id, "visitor-1");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(published.map((m) => m.id), ["m1"]);

  answer = { outcome: "duplicate", action: { id: ACTION_ID, status: "done" }, message: null };
  await hook.post(action);
  await new Promise((r) => setImmediate(r));
  assert.equal(published.length, 1, "a repeat does not wake the agent again");
});

test("action login: a failed read leaves the app as it was", async () => {
  const read = makeActionLoginReader(() => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "relation does not exist" } }) }) }) }),
  }));
  const lookup = withActionLogin(async (id: string) => ({ id, slug: "x" }), read);
  assert.deepEqual(await lookup("app-1"), { id: "app-1", slug: "x", actionLogin: false });
  assert.equal(await withActionLogin(async () => null, read)(), null);
});
