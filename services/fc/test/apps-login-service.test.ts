import assert from "node:assert/strict";
import test from "node:test";
import { applyAuthGate } from "../src/lib/apps-auth-gate.js";
import { proxyToApp } from "../src/lib/apps-vanity.js";
import {
  APP_AUTH_CALLBACK_PATH,
  APP_COOKIE,
  LOGIN_STATE_COOKIE,
  SSO_COOKIE,
  __resetSpentCodes,
  consumeAuthCode,
  mintSsoSession,
  matchesWecomNonce,
  mintWecomNonce,
  verifySsoSession,
} from "../src/lib/apps-auth-session.js";
import {
  handleLoginRequest,
  isLoginHost,
  makeSupabaseLoginAppLookup,
  type LoginApp,
  type LoginServiceDeps,
} from "../src/lib/apps-login-service.js";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const ORG_ID = "cccccccc-dddd-4eee-8fff-000000000000";
// `orgId` is not optional in practice: every identity decision on this page is
// narrowed to it, and a null one is refused as a misconfigured app.
const APP: LoginApp = { id: APP_ID, slug: "report", authMode: "platform", orgId: ORG_ID };
const ORIGIN = "https://report-11111111.apps.example.com";

const BASE_ENV = {
  APPS_AUTH_SESSION_SECRET: "apps-login-test-secret-at-least-32-characters",
  APPS_PUBLIC_DOMAIN: "apps.example.com",
  LOGIN_DOMAIN: "login.example.com",
  SUPABASE_URL: "http://kong:8000",
  SUPABASE_ANON_KEY: "anon-key",
  SUPABASE_PUBLISHABLE_KEY: undefined,
};

async function withEnv(
  extra: Record<string, string | undefined>,
  body: () => Promise<void>,
): Promise<void> {
  const merged = { ...BASE_ENV, ...extra };
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(merged)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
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

type GotrueCall = { url: string; body: any };

function deps(
  overrides: Partial<LoginServiceDeps> & { gotrue?: (call: GotrueCall) => Response } = {},
): LoginServiceDeps & { calls: GotrueCall[] } {
  const calls: GotrueCall[] = [];
  const gotrue = overrides.gotrue ?? (() => new Response(JSON.stringify({ user: { id: "u-1", email: "a@example.com" } }), { status: 200 }));
  return {
    calls,
    lookupApp: overrides.lookupApp ?? (async (id) => (id === APP_ID ? APP : null)),
    createAuthRepository: overrides.createAuthRepository,
    resolveTenantIdentity: overrides.resolveTenantIdentity,
    rateLimited: overrides.rateLimited ?? (() => false),
    secureCookies: overrides.secureCookies ?? true,
    fetchImpl: (async (url: any, init: any) => {
      const call = { url: String(url), body: init?.body ? JSON.parse(init.body) : null };
      calls.push(call);
      return gotrue(call);
    }) as unknown as typeof fetch,
  };
}

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://login.example.com${path}`, { method: "GET", headers });

const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`https://login.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });

const flow = { app: APP_ID, r: ORIGIN, next: "/report" };

function cookieValue(response: Response, name: string): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const match = raw.match(new RegExp(`${name}=([^;]+)`));
  assert.ok(match, `missing ${name} cookie`);
  return match[1];
}

// --- host routing -----------------------------------------------------------

test("only the configured login hostname is claimed", () => {
  const env = { LOGIN_DOMAIN: "login.example.com" } as NodeJS.ProcessEnv;
  assert.equal(isLoginHost("login.example.com", env), true);
  assert.equal(isLoginHost("LOGIN.EXAMPLE.COM", env), true);
  assert.equal(isLoginHost("login.example.com:443", env), true);
  assert.equal(isLoginHost("api.example.com", env), false);
  assert.equal(isLoginHost("report-1.apps.example.com", env), false);
  assert.equal(isLoginHost(undefined, env), false);
  // Unset LOGIN_DOMAIN must claim nothing at all, or a deployment without a
  // login service would swallow every hostname.
  assert.equal(isLoginHost("login.example.com", {} as NodeJS.ProcessEnv), false);
});

test("unknown paths fall through so /healthz still answers here", async () => {
  await withEnv({}, async () => {
    assert.equal(await handleLoginRequest(get("/healthz"), deps()), null);
    assert.equal(await handleLoginRequest(get("/v1/teams"), deps()), null);
  });
});

// --- the page ---------------------------------------------------------------

test("the bare login domain says where you are", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(get("/"), deps());
    assert.equal(res?.status, 200);
    assert.match(await res!.text(), /请从你要访问的应用地址进入/);
  });
});

test("the bare login domain names the signed-in account", async () => {
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u-1", email: "who@example.com" });
    const res = await handleLoginRequest(get("/", { cookie: `${SSO_COOKIE}=${token}` }), deps());
    const html = await res!.text();
    assert.match(html, /已登录/);
    assert.match(html, /who@example\.com/);
  });
});

test("an unauthenticated visitor gets the email form", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&next=%2Freport`),
      deps(),
    );
    assert.equal(res?.status, 200);
    const html = await res!.text();
    assert.match(html, /发送验证码/);
    assert.match(html, /action="\/otp"/);
    // The flow parameters survive into the form or the second post loses them.
    assert.match(html, new RegExp(`name="app" value="${APP_ID}"`));
    assert.match(html, /name="next" value="\/report"/);
    assert.equal(res!.headers.get("cache-control"), "no-store");
  });
});

// --- SSO --------------------------------------------------------------------

test("an existing SSO session skips the form and bounces with a code", async () => {
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u-7", email: "sso@example.com" });
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&next=%2Fdash`, { cookie: `${SSO_COOKIE}=${token}` }),
      deps(),
    );
    assert.equal(res?.status, 302);
    const location = new URL(res!.headers.get("location")!);
    assert.equal(location.origin, ORIGIN);
    assert.equal(location.pathname, APP_AUTH_CALLBACK_PATH);
    assert.equal(location.searchParams.get("next"), "/dash");

    const claims = await consumeAuthCode(location.searchParams.get("code")!, {
      appId: APP_ID,
      redirect: ORIGIN,
    });
    assert.equal(claims?.sub, "u-7");
    assert.equal(claims?.email, "sso@example.com");
  });
});

// --- tenant identity (one identity per org) -----------------------------------

test("an email sign-in lands as the person's identity in the app's org", async () => {
  // Their identity in this org sits on a synthetic account; signing in as the
  // real-email account would be refused by the gateway.
  await withEnv({}, async () => {
    const seen: any[] = [];
    const d = deps({
      gotrue: () => new Response(JSON.stringify({ user: { id: "u-own", email: "me@example.com" } }), { status: 200 }),
      resolveTenantIdentity: async (visitor, orgId) => {
        seen.push({ visitor, orgId });
        return { user: { sub: "u-in-org", email: visitor.email }, inOrg: true };
      },
    });
    const res = await handleLoginRequest(post("/verify", { ...flow, email: "me@example.com", code: "123456" }), d);
    assert.equal(res?.status, 302);
    assert.deepEqual(seen, [{ visitor: { sub: "u-own", email: "me@example.com" }, orgId: ORG_ID }]);
    const location = new URL(res!.headers.get("location")!);
    const claims = await consumeAuthCode(location.searchParams.get("code")!, { appId: APP_ID, redirect: ORIGIN });
    assert.equal(claims?.sub, "u-in-org");
    assert.equal(claims?.email, "me@example.com");
  });
});

test("a failed tenant lookup keeps the account that signed in", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () => new Response(JSON.stringify({ user: { id: "u-own", email: "me@example.com" } }), { status: 200 }),
      resolveTenantIdentity: async () => {
        throw new Error("email link lookup failed: permission denied for table email_users_links");
      },
    });
    const res = await handleLoginRequest(post("/verify", { ...flow, email: "me@example.com", code: "123456" }), d);
    assert.equal(res?.status, 302);
    const location = new URL(res!.headers.get("location")!);
    const claims = await consumeAuthCode(location.searchParams.get("code")!, { appId: APP_ID, redirect: ORIGIN });
    assert.equal(claims?.sub, "u-own");
  });
});

test("the SSO shortcut carries the visitor over to their identity in this org", async () => {
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u-other-org", email: "sso@example.com" });
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&next=%2Fdash`, { cookie: `${SSO_COOKIE}=${token}` }),
      deps({ resolveTenantIdentity: async (v) => ({ user: { sub: "u-here", email: v.email }, inOrg: true }) }),
    );
    assert.equal(res?.status, 302);
    const location = new URL(res!.headers.get("location")!);
    const claims = await consumeAuthCode(location.searchParams.get("code")!, { appId: APP_ID, redirect: ORIGIN });
    assert.equal(claims?.sub, "u-here");
  });
});

test("the SSO shortcut stands down when the visitor has no identity in an org-only app", async () => {
  // Bouncing them in would only land on the gateway's refusal; the form lets
  // them sign in as someone who belongs here.
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u-other-org", email: "sso@example.com" });
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&next=%2Fdash`, { cookie: `${SSO_COOKIE}=${token}` }),
      deps({ resolveTenantIdentity: async (v) => ({ user: v, inOrg: false }) }),
    );
    assert.equal(res?.status, 200);
    assert.match(await res!.text(), /action="\/otp"/);
  });
});

test("the SSO shortcut still admits a visitor from outside the org to an any-audience app", async () => {
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u-outsider", email: "sso@example.com" });
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&next=%2Fdash`, { cookie: `${SSO_COOKIE}=${token}` }),
      deps({
        lookupApp: async (id) => (id === APP_ID ? { ...APP, authAudience: "any" } : null),
        resolveTenantIdentity: async (v) => ({ user: v, inOrg: false }),
      }),
    );
    assert.equal(res?.status, 302);
  });
});

// --- app resolution ---------------------------------------------------------

test("a missing app and a login-less app answer identically", async () => {
  await withEnv({}, async () => {
    const missing = await handleLoginRequest(
      get("/?app=99999999-2222-3333-4444-555555555555"),
      deps(),
    );
    const noLogin = await handleLoginRequest(
      get(`/?app=${APP_ID}`),
      deps({ lookupApp: async () => ({ ...APP, authMode: "none" }) }),
    );
    assert.equal(missing?.status, 404);
    assert.equal(noLogin?.status, 404);
    // Identical bodies: differing ones would make this an app-existence oracle.
    assert.equal(await missing!.text(), await noLogin!.text());
  });
});

test("a deployment with no apps domain cannot log anyone in", async () => {
  await withEnv({ APPS_PUBLIC_DOMAIN: undefined }, async () => {
    const res = await handleLoginRequest(get(`/?app=${APP_ID}`), deps());
    assert.equal(res?.status, 400);
    assert.match(await res!.text(), /没有配置应用域名/);
  });
});

// --- open redirect (R9) -----------------------------------------------------

test("a return address that is not this app's is refused, not rewritten", async () => {
  await withEnv({}, async () => {
    for (const r of [
      "https://evil.example.com",
      "https://report-11111111.apps.example.com.evil.com",
      "http://report-11111111.apps.example.com",
      "//evil.example.com",
    ]) {
      const res = await handleLoginRequest(
        get(`/?app=${APP_ID}&r=${encodeURIComponent(r)}`),
        deps(),
      );
      assert.equal(res?.status, 400, `must refuse r=${r}`);
      assert.match(await res!.text(), /返回地址与该应用不符/);
    }
  });
});

test("the app's own origin is accepted, with or without a trailing slash", async () => {
  await withEnv({}, async () => {
    for (const r of [ORIGIN, `${ORIGIN}/`]) {
      const res = await handleLoginRequest(
        get(`/?app=${APP_ID}&r=${encodeURIComponent(r)}`),
        deps(),
      );
      assert.equal(res?.status, 200);
    }
  });
});

test("next cannot leave the app", async () => {
  await withEnv({}, async () => {
    const { token } = await mintSsoSession({ sub: "u", email: "e@example.com" });
    for (const [next, expected] of [
      ["//evil.example.com", "/"],
      ["https://evil.example.com", "/"],
      ["/a\\b", "/"],
      ["not-a-path", "/"],
      ["/ok/path?q=1", "/ok/path?q=1"],
    ]) {
      const res = await handleLoginRequest(
        get(`/?app=${APP_ID}&next=${encodeURIComponent(next)}`, {
          cookie: `${SSO_COOKIE}=${token}`,
        }),
        deps(),
      );
      const location = new URL(res!.headers.get("location")!);
      assert.equal(location.searchParams.get("next"), expected, `next=${next}`);
    }
  });
});

// --- sending the code -------------------------------------------------------

test("posting an email asks GoTrue to create the user if new", async () => {
  await withEnv({}, async () => {
    const d = deps();
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "New@Example.com " }), d);
    assert.equal(res?.status, 200);
    const html = await res!.text();
    assert.match(html, /输入验证码/);
    assert.match(html, /最新一封邮件里的验证码/);
    assert.match(html, /data-cooldown="60"/);
    assert.match(html, /disabled/);

    assert.equal(d.calls.length, 1);
    assert.equal(d.calls[0].url, "http://kong:8000/auth/v1/otp");
    // Registering the visitor into our Supabase is the whole point of the
    // feature, so create_user must be explicit rather than left to a default.
    assert.deepEqual(d.calls[0].body, { email: "new@example.com", create_user: true });
  });
});

test("a malformed email never reaches GoTrue", async () => {
  await withEnv({}, async () => {
    const d = deps();
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "nope" }), d);
    assert.equal(res?.status, 400);
    assert.equal(d.calls.length, 0);
  });
});

test("the send endpoint is rate limited per address", async () => {
  await withEnv({}, async () => {
    const seen: string[] = [];
    const d = deps({
      rateLimited: (key, max) => {
        seen.push(`${key}|${max}`);
        return true;
      },
    });
    const res = await handleLoginRequest(
      post("/otp", { ...flow, email: "a@example.com" }, { "x-forwarded-for": "203.0.113.9" }),
      d,
    );
    assert.equal(res?.status, 429);
    assert.equal(d.calls.length, 0, "a limited request must not send mail");
    // Keyed on IP AND address: either alone lets one of the two abuse shapes
    // through (one victim from many hosts, or many victims from one host).
    assert.match(seen[0], /203\.0\.113\.9/);
    assert.match(seen[0], /a@example\.com/);
  });
});

test("GoTrue's own wording never reaches the visitor", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ msg: "signups not allowed for otp on host kong:8000" }), {
          status: 422,
        }),
    });
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "a@example.com" }), d);
    assert.equal(res?.status, 400);
    const html = await res!.text();
    assert.doesNotMatch(html, /kong/);
    assert.doesNotMatch(html, /signups not allowed/);
    assert.match(html, /无法接收验证码/);
  });
});

test("GoTrue 429 on resend stays on the code page and names the wait", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () =>
        new Response(
          JSON.stringify({
            error_code: "over_email_send_rate_limit",
            msg: "For security purposes, you can only request this after 57 seconds.",
          }),
          { status: 429, headers: { "retry-after": "57" } },
        ),
    });
    const res = await handleLoginRequest(
      post("/otp", { ...flow, email: "a@example.com", resend: "1" }),
      d,
    );
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /验证码发送太频繁，请 57 秒后再重新发送/);
    assert.match(html, /action="\/verify"/);
    assert.match(html, /name="email" value="a@example\.com"/);
    assert.match(html, /data-cooldown="57"/);
    assert.match(html, /最新一封邮件里的验证码/);
    assert.doesNotMatch(html, /无法接收验证码/);
    assert.doesNotMatch(html, /For security purposes/);
    assert.doesNotMatch(html, /over_email_send_rate_limit/);
  });
});

test("GoTrue 429 on the first send stays on the email form", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ msg: "you can only request this after 40 seconds" }), {
          status: 429,
        }),
    });
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "a@example.com" }), d);
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /请 40 秒后再重新发送/);
    assert.match(html, /action="\/otp"/);
    assert.doesNotMatch(html, /输入验证码/);
    assert.doesNotMatch(html, /无法接收验证码/);
    assert.doesNotMatch(html, /you can only request/);
  });
});

test("GoTrue 429 without a stated wait falls back to 60 seconds", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () => new Response(JSON.stringify({ error_code: "over_email_send_rate_limit" }), { status: 429 }),
    });
    const res = await handleLoginRequest(
      post("/otp", { ...flow, email: "a@example.com", resend: "1" }),
      d,
    );
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /请 60 秒后再重新发送/);
    assert.match(html, /data-cooldown="60"/);
    assert.match(html, /action="\/verify"/);
  });
});

test("the address limiter on resend stays on the code page", async () => {
  await withEnv({}, async () => {
    const d = deps({ rateLimited: () => true });
    const res = await handleLoginRequest(
      post("/otp", { ...flow, email: "a@example.com", resend: "1" }),
      d,
    );
    assert.equal(res?.status, 429);
    assert.equal(d.calls.length, 0, "a limited request must not send mail");
    const html = await res!.text();
    assert.match(html, /请 60 秒后再重新发送/);
    assert.match(html, /action="\/verify"/);
    assert.match(html, /data-cooldown="60"/);
  });
});

test("an unreachable GoTrue is a 503, not a login page that pretends", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "a@example.com" }), d);
    assert.equal(res?.status, 503);
    assert.match(await res!.text(), /暂时不可用/);
  });
});

// --- verifying the code -----------------------------------------------------

test("a correct code sets the SSO cookie and bounces with a code", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ user: { id: "u-42", email: "real@example.com" } }), {
          status: 200,
        }),
    });
    const res = await handleLoginRequest(
      post("/verify", { ...flow, email: "typed@example.com", code: "123456" }),
      d,
    );
    assert.equal(res?.status, 302);
    assert.deepEqual(d.calls[0].body, {
      type: "email",
      email: "typed@example.com",
      token: "123456",
    });

    const cookie = res!.headers.get("set-cookie")!;
    assert.match(cookie, new RegExp(`^${SSO_COOKIE}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);

    const location = new URL(res!.headers.get("location")!);
    const claims = await consumeAuthCode(location.searchParams.get("code")!, {
      appId: APP_ID,
      redirect: ORIGIN,
    });
    // The identity comes from GoTrue's answer, not from what was typed in.
    assert.equal(claims?.sub, "u-42");
    assert.equal(claims?.email, "real@example.com");
  });
});

test("a wrong code does not set a cookie", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () => new Response(JSON.stringify({ msg: "Token has expired" }), { status: 403 }),
    });
    const res = await handleLoginRequest(
      post("/verify", { ...flow, email: "a@example.com", code: "000000" }),
      d,
    );
    assert.equal(res?.status, 400);
    assert.equal(res!.headers.get("set-cookie"), null);
    const html = await res!.text();
    assert.match(html, /验证码不正确或已过期/);
    // Still on the code step, with the address kept, so the visitor can retype
    // the code instead of starting over. A wrong code is not a new send, so
    // the resend button stays clickable.
    assert.match(html, /action="\/verify"/);
    assert.doesNotMatch(html, /data-cooldown="/);
    assert.match(html, /name="email" value="a@example\.com"/);
  });
});

test("a rate-limited code check stays on the code page without a resend countdown", async () => {
  await withEnv({}, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ msg: "you can only request this after 12 seconds" }), { status: 429 }),
    });
    const res = await handleLoginRequest(
      post("/verify", { ...flow, email: "a@example.com", code: "123456" }),
      d,
    );
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /尝试过于频繁，请稍后再试/);
    assert.match(html, /action="\/verify"/);
    assert.doesNotMatch(html, /请 12 秒后再重新发送/);
    assert.doesNotMatch(html, /data-cooldown="/);
    assert.doesNotMatch(html, /you can only request/);
  });
});

test("a 200 with no user is treated as unavailable, not as a login", async () => {
  await withEnv({}, async () => {
    const d = deps({ gotrue: () => new Response(JSON.stringify({}), { status: 200 }) });
    const res = await handleLoginRequest(
      post("/verify", { ...flow, email: "a@example.com", code: "123456" }),
      d,
    );
    assert.equal(res?.status, 503);
    assert.equal(res!.headers.get("set-cookie"), null);
  });
});

test("verify refuses a foreign return address before calling GoTrue", async () => {
  await withEnv({}, async () => {
    const d = deps();
    const res = await handleLoginRequest(
      post("/verify", {
        app: APP_ID,
        r: "https://evil.example.com",
        next: "/",
        email: "a@example.com",
        code: "123456",
      }),
      d,
    );
    assert.equal(res?.status, 400);
    assert.equal(d.calls.length, 0);
  });
});

// --- logout -----------------------------------------------------------------

test("logout expires the SSO cookie", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(post("/logout", {}), deps());
    assert.equal(res?.status, 302);
    const cookie = res!.headers.get("set-cookie")!;
    assert.match(cookie, new RegExp(`^${SSO_COOKIE}=;`));
    assert.match(cookie, /Max-Age=0/);
  });
});

test("a plain-http box gets cookies without Secure", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(post("/logout", {}), deps({ secureCookies: false }));
    assert.doesNotMatch(res!.headers.get("set-cookie")!, /Secure/);
  });
});

test("GET on a POST-only path restarts the flow instead of erroring", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(get("/verify"), deps());
    assert.equal(res?.status, 302);
    assert.equal(res!.headers.get("location"), "/");
  });
});

// --- escaping ---------------------------------------------------------------

test("an address containing markup cannot break out of the page", async () => {
  await withEnv({}, async () => {
    const nasty = `"><script>alert(1)</script>@example.com`;
    const res = await handleLoginRequest(post("/otp", { ...flow, email: nasty }), deps());
    const html = await res!.text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;/);
  });
});

// --- configured login methods ---------------------------------------------

test("the login page mirrors enabled FC auth methods", async () => {
  await withEnv(
    {
      APP_FEATURES_JSON: JSON.stringify({ auth: { phone: true, google: true, password: true, webSSO: true } }),
      WEBSSO_LOGIN_URL: "https://admin.example.com/sign-in",
    },
    async () => {
      const res = await handleLoginRequest(get(`/?app=${APP_ID}`), deps());
      const html = await res!.text();
      assert.match(html, /手机号登录/);
      assert.match(html, /密码登录/);
      assert.match(html, /Google 登录/);
      assert.doesNotMatch(html, /微信登录/, "wechat is off in this config");
      assert.doesNotMatch(html, /快捷登录|\/sso/, "web SSO is never offered to app visitors");
    },
  );
});

test("with every optional method off, the page is the email form alone", async () => {
  await withEnv(
    { APP_FEATURES_JSON: JSON.stringify({ auth: { phone: false, google: false, password: false } }) },
    async () => {
      const html = await (await handleLoginRequest(get(`/?app=${APP_ID}`), deps()))!.text();
      assert.match(html, /action="\/otp"/);
      assert.doesNotMatch(html, /class="tabs"/, "one method needs no tabs");
      assert.doesNotMatch(html, /Google 登录|手机号登录|密码登录/);
    },
  );
});

test("the login page names the app, its team, and the host the visitor returns to", async () => {
  await withEnv({}, async () => {
    const named: LoginApp = { ...APP, name: "周报 <助手>", teamName: "研发效能部" };
    const res = await handleLoginRequest(get(`/?app=${APP_ID}`), deps({ lookupApp: async () => named }));
    const html = await res!.text();
    assert.match(html, /<title>登录 · 周报 &lt;助手&gt;<\/title>/);
    assert.doesNotMatch(html, /<助手>/);
    assert.match(html, /研发效能部/);
    assert.match(html, /report-11111111\.apps\.example\.com/);
  });
});

test("an app with no name is named by its slug", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(get(`/?app=${APP_ID}`), deps());
    assert.match(await res!.text(), /<title>登录 · report<\/title>/);
  });
});

test("resending an email code says a new one went out", async () => {
  await withEnv({}, async () => {
    const res = await handleLoginRequest(post("/otp", { ...flow, email: "a@example.com", resend: "1" }), deps());
    assert.equal(res?.status, 200);
    const html = await res!.text();
    assert.match(html, /新的验证码已发送/);
    assert.match(html, /data-cooldown="60"/);
    assert.match(html, /action="\/verify"/);
  });
});

test("password login signs in through GoTrue where the config enables it", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { password: true } }) }, async () => {
    const d = deps();
    const res = await handleLoginRequest(
      post("/password", { ...flow, email: "A@Example.com", password: "hunter2" }),
      d,
    );
    assert.equal(res?.status, 302);
    assert.match(res!.headers.get("location")!, new RegExp(`^${ORIGIN}${APP_AUTH_CALLBACK_PATH}`));
    assert.match(res!.headers.get("set-cookie")!, new RegExp(`^${SSO_COOKIE}=`));
    assert.equal(d.calls[0].url, "http://kong:8000/auth/v1/token?grant_type=password");
    assert.deepEqual(d.calls[0].body, { email: "a@example.com", password: "hunter2" });
  });
});

test("a rejected password gets one message and is never written back into the page", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { password: true } }) }, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid login credentials" }), {
          status: 400,
        }),
    });
    const res = await handleLoginRequest(
      post("/password", { ...flow, email: "a@example.com", password: "s3cret-typed" }),
      d,
    );
    assert.equal(res?.status, 400);
    const html = await res!.text();
    assert.match(html, /邮箱或密码不正确/);
    assert.doesNotMatch(html, /Invalid login credentials/);
    assert.doesNotMatch(html, /s3cret-typed/);
    assert.match(html, /name="email" type="email"[^>]*value="a@example\.com"/);
  });
});

test("a rate-limited password login does not talk about resending a code", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { password: true } }) }, async () => {
    const d = deps({
      gotrue: () =>
        new Response(JSON.stringify({ msg: "you can only request this after 20 seconds" }), { status: 429 }),
    });
    const res = await handleLoginRequest(
      post("/password", { ...flow, email: "a@example.com", password: "s3cret-typed" }),
      d,
    );
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /尝试过于频繁，请稍后再试/);
    assert.match(html, /action="\/password"/);
    assert.doesNotMatch(html, /验证码发送太频繁/);
    assert.doesNotMatch(html, /s3cret-typed/);
    assert.doesNotMatch(html, /you can only request/);
  });
});

test("password login is refused where the config leaves it off", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { password: false } }) }, async () => {
    const d = deps();
    const res = await handleLoginRequest(
      post("/password", { ...flow, email: "a@example.com", password: "x" }),
      d,
    );
    assert.equal(res?.status, 404);
    assert.equal(d.calls.length, 0);
    const form = await handleLoginRequest(get(`/?app=${APP_ID}&method=password`), d);
    assert.doesNotMatch(await form!.text(), /action="\/password"/);
  });
});

test("phone login uses the existing auth repository and does not bootstrap a team", async () => {
  await withEnv(
    { APP_FEATURES_JSON: JSON.stringify({ auth: { phone: true } }) },
    async () => {
      const calls: any[] = [];
      const d = deps({
        createAuthRepository: () => ({
          phoneSendCode: async (args: any) => calls.push(["send", args]),
          phoneLogin: async (args: any) => {
            calls.push(["login", args]);
            return {
              session: { user: { id: "phone-user", email: "13700000000@phone.example" } },
            };
          },
        }),
      });
      const sent = await handleLoginRequest(
        post("/phone", { ...flow, phone: "+8613700000000" }),
        d,
      );
      assert.equal(sent?.status, 200);
      assert.match(await sent!.text(), /action="\/phone\/verify"/);
      assert.deepEqual(calls[0], ["send", { phone: "+8613700000000", captchaVerify: "fc-app-login" }]);

      const verified = await handleLoginRequest(
        post("/phone/verify", { ...flow, phone: "+8613700000000", code: "123456" }),
        d,
      );
      assert.equal(verified?.status, 302);
      assert.match(verified!.headers.get("location")!, new RegExp(`^${ORIGIN}${APP_AUTH_CALLBACK_PATH}`));
      // The tenant travels with every call from this page, and signup is off
      // because this fixture's app names no `any` audience anywhere.
      assert.deepEqual(calls[1], [
        "login",
        {
          phone: "+8613700000000",
          code: "123456",
          userId: undefined,
          tenantOrgId: ORG_ID,
          allowSignup: false,
        },
      ]);
      assert.match(verified!.headers.get("set-cookie")!, new RegExp(`^${SSO_COOKIE}=`));
    },
  );
});

test("phone resend rate limit stays on the code page", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { phone: true } }) }, async () => {
    const d = deps({
      createAuthRepository: () => ({
        phoneSendCode: async () => {
          throw Object.assign(new Error("验证码发送过于频繁，请60秒后重试"), { statusCode: 429 });
        },
        phoneLogin: async () => ({}),
      }),
    });
    const res = await handleLoginRequest(
      post("/phone", { ...flow, phone: "+8613700000000", resend: "1" }),
      d,
    );
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /请 60 秒后再重新发送/);
    assert.match(html, /action="\/phone\/verify"/);
    assert.match(html, /data-cooldown="60"/);
    assert.match(html, /最新一条短信里的验证码/);
    assert.doesNotMatch(html, /请60秒后重试/);
  });
});

test("phone first-send rate limit stays on the phone form", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { phone: true } }) }, async () => {
    const d = deps({
      createAuthRepository: () => ({
        phoneSendCode: async () => {
          throw Object.assign(new Error("slow down"), { statusCode: 429 });
        },
        phoneLogin: async () => ({}),
      }),
    });
    const res = await handleLoginRequest(post("/phone", { ...flow, phone: "+8613700000000" }), d);
    assert.equal(res?.status, 429);
    const html = await res!.text();
    assert.match(html, /请 60 秒后再重新发送/);
    assert.match(html, /发送验证码/);
    assert.doesNotMatch(html, /输入验证码/);
    assert.doesNotMatch(html, /slow down/);
  });
});

test("phone login supports the repository's multi-account picker", async () => {
  await withEnv(
    { APP_FEATURES_JSON: JSON.stringify({ auth: { phone: true } }) },
    async () => {
      const selected: any[] = [];
      const d = deps({
        createAuthRepository: () => ({
          phoneSendCode: async () => {},
          phoneLogin: async (args: any) => {
            selected.push(args);
            if (!args.userId) {
              return {
                multiUser: true,
                users: [
                  { id: "u-2", nickname: "小王", org_name: "研发部", admin_type: 1, email: "wang@x.test" },
                  { id: "u-3", nickname: "小王", org_name: "研发部", admin_type: 2, email: "wang@corp.test" },
                ],
              };
            }
            return { session: { user: { id: "u-2", email: "u-2@example.com" } } };
          },
        }),
      });
      const picker = await handleLoginRequest(
        post("/phone/verify", { ...flow, phone: "13700000000", code: "123456" }),
        d,
      );
      assert.equal(picker?.status, 200);
      const pickerHtml = await picker!.text();
      // Every entry is in the SAME tenant now, so the org name is identical on
      // all of them and is not what the visitor is choosing between. The kind
      // of identity and the email are.
      assert.match(pickerHtml, /访客/);
      assert.match(pickerHtml, /成员/);
      assert.match(pickerHtml, /wang@x\.test/);
      assert.match(pickerHtml, /wang@corp\.test/);
      assert.doesNotMatch(pickerHtml, /研发部/, "the org name is the same on every row; showing it says nothing");

      const completed = await handleLoginRequest(
        post("/phone/select", { ...flow, phone: "13700000000", code: "123456", userId: "u-2" }),
        d,
      );
      assert.equal(completed?.status, 302);
      assert.equal(selected[1].userId, "u-2");
    },
  );
});

test("Google login uses the central login host as a PKCE callback", async () => {
  await withEnv(
    { APP_FEATURES_JSON: JSON.stringify({ auth: { google: true } }) },
    async () => {
      const d = deps();
      const start = await handleLoginRequest(get(`/oauth/google?app=${APP_ID}&r=${encodeURIComponent(ORIGIN)}`), d);
      assert.equal(start?.status, 302);
      const authorize = new URL(start!.headers.get("location")!);
      assert.equal(authorize.searchParams.get("provider"), "google");
      const returnTo = new URL(authorize.searchParams.get("redirect_to")!);
      assert.equal(returnTo.origin + returnTo.pathname, "https://login.example.com/oauth/callback");
      assert.equal(authorize.searchParams.has("state"), false, "GoTrue owns the provider state");
      assert.equal(authorize.searchParams.get("code_challenge_method"), "s256");
      const state = returnTo.searchParams.get("login_state")!;
      assert.ok(state);
      const callback = await handleLoginRequest(
        get(`/oauth/callback?code=provider-code&login_state=${encodeURIComponent(state)}`, {
          cookie: `${LOGIN_STATE_COOKIE}=${cookieValue(start!, LOGIN_STATE_COOKIE)}`,
        }),
        d,
      );
      assert.equal(callback?.status, 302);
      assert.match(d.calls[0].url, /grant_type=pkce/);
      assert.equal(d.calls[0].body.auth_code, "provider-code");
      assert.ok(d.calls[0].body.code_verifier);
      assert.match(callback!.headers.get("location")!, new RegExp(`^${ORIGIN}${APP_AUTH_CALLBACK_PATH}`));
      assert.match(callback!.headers.get("set-cookie")!, new RegExp(`${SSO_COOKIE}=`));
      assert.match(callback!.headers.get("set-cookie")!, new RegExp(`${LOGIN_STATE_COOKIE}=;`));
    },
  );
});

test("OAuth callbacks reject missing, tampered, legacy or mismatched login state before exchange", async () => {
  await withEnv({ APP_FEATURES_JSON: JSON.stringify({ auth: { google: true } }) }, async () => {
    const d = deps();
    const start = await handleLoginRequest(get(`/oauth/google?app=${APP_ID}&r=${encodeURIComponent(ORIGIN)}`), d);
    const other = await handleLoginRequest(get(`/oauth/google?app=${APP_ID}&r=${encodeURIComponent(ORIGIN)}`), d);
    const authorize = new URL(start!.headers.get("location")!);
    const state = new URL(authorize.searchParams.get("redirect_to")!).searchParams.get("login_state")!;
    assert.ok(state);
    const cookie = `${LOGIN_STATE_COOKIE}=${cookieValue(start!, LOGIN_STATE_COOKIE)}`;
    for (const [query, header] of [
      ["code=provider-code", cookie],
      ["code=provider-code&login_state=tampered", cookie],
      [`code=provider-code&state=${state}`, cookie],
      [`code=provider-code&login_state=${state}`, ""],
      [`code=provider-code&login_state=${state}`, `${LOGIN_STATE_COOKIE}=${cookieValue(other!, LOGIN_STATE_COOKIE)}`],
    ]) {
      const result = await handleLoginRequest(get(`/oauth/callback?${query}`, { cookie: header }), d);
      assert.equal(result?.status, 400);
      assert.match(result!.headers.get("set-cookie")!, new RegExp(`${LOGIN_STATE_COOKIE}=;`));
    }
    assert.equal(d.calls.length, 0, "invalid callbacks must never exchange codes");
  });
});

test("Web SSO is not part of app login, even where the deployment enables it", async () => {
  await withEnv(
    {
      APP_FEATURES_JSON: JSON.stringify({ auth: { webSSO: true } }),
      WEBSSO_LOGIN_URL: "https://admin.example.com/sign-in",
    },
    async () => {
      const d = deps();
      for (const path of [`/sso?app=${APP_ID}&r=${encodeURIComponent(ORIGIN)}`, "/sso/callback?state=x"]) {
        assert.equal(await handleLoginRequest(get(path), d), null, path);
      }
      assert.equal(await handleLoginRequest(post("/sso/exchange", { refresh_token: "r" }), d), null);
      assert.equal(d.calls.length, 0);
    },
  );
});

// --- custom domains ---------------------------------------------------------

const CUSTOM = "https://hire.example.org";
const TEAM_ID = "22222222-3333-4444-5555-666666666666";

test("a verified custom domain is a return address the login page accepts", async () => {
  await withEnv({}, async () => {
    const app: LoginApp = { ...APP, customDomain: "hire.example.org", customDomainVerifiedAt: "2026-09-10T10:43:48Z" };
    const d = deps({ lookupApp: async () => app });
    const page = await handleLoginRequest(
      get(`/?app=${APP_ID}&r=${encodeURIComponent(CUSTOM)}&next=%2Fcustom-apply`),
      d,
    );
    assert.equal(page?.status, 200);
    const html = await page!.text();
    assert.match(html, /name="r" value="https:\/\/hire\.example\.org"/);
    assert.match(html, /<span class="host">hire\.example\.org<\/span>/);

    // And the code goes back to the custom domain, where the visitor started,
    // not to the vanity name the session cookie would be useless on.
    const verified = await handleLoginRequest(
      post("/verify", { app: APP_ID, r: CUSTOM, next: "/custom-apply", email: "a@example.com", code: "123456" }),
      d,
    );
    assert.equal(verified?.status, 302);
    assert.match(verified!.headers.get("location")!, new RegExp(`^${CUSTOM}${APP_AUTH_CALLBACK_PATH}\\?code=`));
  });
});

test("an unverified custom domain is still refused as a return address", async () => {
  await withEnv({}, async () => {
    const app: LoginApp = { ...APP, customDomain: "hire.example.org", customDomainVerifiedAt: null };
    const res = await handleLoginRequest(
      get(`/?app=${APP_ID}&r=${encodeURIComponent(CUSTOM)}`),
      deps({ lookupApp: async () => app }),
    );
    assert.equal(res?.status, 400);
    assert.match(await res!.text(), /返回地址与该应用不符/);
  });
});

test("the app lookup reads the custom domain columns the return check needs", async () => {
  const calls: any[] = [];
  const row = {
    id: APP_ID,
    slug: "report",
    app_code: "k7m2q9vx4n8p",
    uses_app_code_domain: true,
    name: "周报",
    auth_mode: "platform",
    custom_domain: "hire.example.org",
    custom_domain_verified_at: "2026-09-10T10:43:48Z",
  };
  let built = 0;
  const client = {
    from(table: string) {
      const q: any = {
        select(cols: string) { calls.push(["select", table, cols]); return q; },
        eq(col: string, val: string) { calls.push(["eq", table, col, val]); return q; },
        maybeSingle: async () =>
          table === "apps" ? { data: row, error: null }
            // The team is the app's link (P3.1), then its name.
            : table === "app_links" ? { data: { team_id: TEAM_ID }, error: null }
            : { data: { name: " 研发效能部 " }, error: null },
      };
      return q;
    },
  };
  const lookup = makeSupabaseLoginAppLookup(() => { built++; return client; });

  assert.deepEqual(await lookup(APP_ID), {
    id: APP_ID,
    slug: "report",
    appCode: "k7m2q9vx4n8p",
    usesAppCodeDomain: true,
    name: "周报",
    teamName: "研发效能部",
    authMode: "platform",
    orgId: null,
    authAudience: null,
    authScope: null,
    authRules: null,
    customDomain: "hire.example.org",
    customDomainVerifiedAt: "2026-09-10T10:43:48Z",
  });
  const selected = calls.find((c) => c[0] === "select" && c[1] === "apps")[2]
    .split(",")
    .map((col: string) => col.trim());
  // org_id and the three auth_* columns decide who the picker may offer and
  // whether an account may be created — a column missing here is the bug this
  // assertion exists to catch, which is how the custom-domain pair got here.
  for (const col of [
    "app_code", "uses_app_code_domain",
    "custom_domain", "custom_domain_verified_at", "name", "auth_mode",
    "org_id", "auth_audience", "auth_scope", "auth_rules",
  ]) {
    assert.ok(selected.includes(col), `the apps lookup must select ${col}`);
  }
  // The team comes from the app's link (P3.1); apps.team_id goes in P3.4.
  assert.ok(!selected.includes("team_id"), "the apps lookup must not select team_id");
  assert.deepEqual(calls.find((c) => c[0] === "eq" && c[1] === "app_links"), ["eq", "app_links", "app_id", APP_ID]);
  assert.deepEqual(calls.find((c) => c[0] === "eq" && c[1] === "teams"), ["eq", "teams", "id", TEAM_ID]);

  assert.equal(await lookup("not-a-uuid"), null);
  assert.equal(built, 1, "a malformed id never reaches the database");
});

test("the app lookup surfaces a query error, but a failed team read only drops the caption", async () => {
  const failing = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "boom" } }) }) }) }),
  };
  await assert.rejects(() => makeSupabaseLoginAppLookup(() => failing)(APP_ID), /login app lookup failed: boom/);

  const teamsDown = {
    from(table: string) {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (table === "teams") throw new Error("teams unavailable");
              return { data: { id: APP_ID, slug: "report", name: null, team_id: TEAM_ID, auth_mode: "platform" }, error: null };
            },
          }),
        }),
      };
    },
  };
  const app = await makeSupabaseLoginAppLookup(() => teamsDown)(APP_ID);
  assert.equal(app?.teamName, null);
  assert.equal(app?.customDomain, null);
  assert.equal(app?.customDomainVerifiedAt, null);
});

import { appOrigins } from "../src/lib/apps-public-host.js";

test("login return origins include both code and existing name-based addresses", () => {
  assert.deepEqual(appOrigins({ id: "18e4ecad-6189-495b-a873-7fe09179a5f5", slug: "shop", appCode: "k7m2q9vx4n8p", usesAppCodeDomain: true }, { APPS_PUBLIC_DOMAIN: "apps.example.com" }), [
    "https://a-k7m2q9vx4n8p.apps.example.com",
    "https://shop-18e4ecad.apps.example.com",
  ]);
});

test("login lookup loads the code needed to validate a code-host return address", async () => {
  const client = { from() { return { select() { return this; }, eq() { return this; },
    maybeSingle: async () => ({ data: { id: "18e4ecad-6189-495b-a873-7fe09179a5f5", slug: "门店大盘", app_code: "k7m2q9vx4n8p", uses_app_code_domain: true, auth_mode: "platform" }, error: null }),
  }; } };
  const app = await makeSupabaseLoginAppLookup(() => client)("18e4ecad-6189-495b-a873-7fe09179a5f5");
  assert.equal(app?.appCode, "k7m2q9vx4n8p");
  assert.ok(appOrigins(app!, { APPS_PUBLIC_DOMAIN: "apps.example.com" }).includes("https://a-k7m2q9vx4n8p.apps.example.com"));
});

test("disabled code origins are rejected until activation", () => {
  assert.deepEqual(appOrigins({ id: "18e4ecad-6189-495b-a873-7fe09179a5f5", slug: "shop", appCode: "k7m2q9vx4n8p", usesAppCodeDomain: false }, { APPS_PUBLIC_DOMAIN: "apps.example.com" }), ["https://shop-18e4ecad.apps.example.com"]);
});


test("missing code mode remains legacy and verified custom domains remain accepted", () => {
  const app = { id: APP_ID, slug: "report", appCode: "k7m2q9vx4n8p", customDomain: "shop.example.org" };
  assert.deepEqual(appOrigins(app, BASE_ENV), [ORIGIN]);
  assert.deepEqual(appOrigins({ ...app, customDomainVerifiedAt: "2026-10-19" }, BASE_ENV), [ORIGIN, "https://shop.example.org"]);
});

test("the login service accepts code return addresses only after activation", async () => {
  await withEnv({}, async () => {
    for (const mode of [undefined, false, true]) {
      const lookupApp = async () => ({ ...APP, appCode: "k7m2q9vx4n8p", usesAppCodeDomain: mode });
      const response = await handleLoginRequest(get("/?" + new URLSearchParams({ ...flow, r: "https://a-k7m2q9vx4n8p.apps.example.com" })), deps({ lookupApp }));
      assert.equal(response!.status, mode === true ? 200 : 400);
    }
  });
});

test("WeCom apps use silent login only in WeCom and expose QR to regular browsers", async () => {
  await withEnv({}, async () => {
    const { wecomApps, starts } = wecomTestFlow();
    const d = { ...deps(), wecomApps };
    const path = `/?app=${APP_ID}&next=%2Freports%3Fweek%3D1`;
    const regular = (await handleLoginRequest(get(path), d))!;
    const html = await regular.text();
    assert.match(html, /企业微信登录/);
    assert.match(html, /有可用的邮箱地址时/);

    const mobile = (await handleLoginRequest(get(path, { "user-agent": "Mozilla/5.0 wxwork/5.0.0" }), d))!;
    assert.equal(mobile.status, 302);
    assert.equal(new URL(mobile.headers.get("location")!).hostname, "open.weixin.qq.com");
    assert.equal(starts.at(-1)?.mode, "silent");
    assert.equal(starts.at(-1)?.next, "/reports?week=1");
    assert.match(mobile.headers.get("set-cookie") ?? "", /HttpOnly/);

    const qr = (await handleLoginRequest(get(`/oauth/wecom?app=${APP_ID}`), d))!;
    assert.equal(qr.status, 302);
    assert.equal(starts.at(-1)?.mode, "qr");
    const fallback = (await handleLoginRequest(get(path + "&wecom_failed=1", { "user-agent": "wxwork/5.0" }), d))!;
    assert.equal(fallback.status, 200);
    assert.match(await fallback.text(), /企业微信登录/);

    const unbound = (await handleLoginRequest(get(path), { ...d, wecomApps: { ...wecomApps, bindingForOrg: async () => null } }))!;
    assert.doesNotMatch(await unbound.text(), /企业微信登录/);
  });
});

function wecomTestFlow() {
  const starts: Parameters<NonNullable<LoginServiceDeps["wecomApps"]>["start"]>[0][] = [];
  const wecomApps: NonNullable<LoginServiceDeps["wecomApps"]> = {
    checkLink: undefined,
    verifiedEmail: undefined,
    async complete() { throw new Error("not used"); },
    async bindingForOrg() { return { tenantId: "bound-corp" }; },
    async start(args) { starts.push(args); return "https://open.weixin.qq.com/connect/oauth2/authorize"; },
    async callback() { throw new Error("not used"); },
    async handoff() { return null; },
    async consume() { return false; },
    async consumeAppCode() { return false; },
  };
  return { wecomApps, starts };
}

test("WeCom handoff redeems on the initiating browser, restores either registered domain and scopes central SSO", async () => {
  await withEnv({}, async () => {
    const customOrigin = "https://reports.example.org";
    const app = { ...APP, customDomain: "reports.example.org", customDomainVerifiedAt: "2026-12-12T00:00:00Z" };
    const secondAppId = "22222222-3333-4444-5555-666666666666";
    const outsideAppId = "33333333-4444-5555-6666-777777777777";
    const next = "/reports?week=1&from=wecom";
    const { wecomApps } = wecomTestFlow();
    const readApps = async (id: string) => {
      if (id === APP_ID) return app;
      if (id === secondAppId) return { ...APP, id };
      if (id === outsideAppId) return { ...APP, id, orgId: "other-org" };
      return null;
    };
    for (const origin of [ORIGIN, customOrigin]) {
      let consumed = false;
      const d = {
        ...deps({ lookupApp: readApps }),
        wecomApps: {
          ...wecomApps,
          async handoff(_handoff: string, nonce: string) {
            if (nonce !== "valid-browser" || consumed) return null;
            return {
              appId: APP_ID, orgId: ORG_ID, tenantId: "bound-corp", origin, next,
              userId: "established-member", mode: "silent" as const, state: "state",
              browserHash: "hash", expiresAt: "", callbackAt: "", consumedAt: null, handoffHash: "hash",
            };
          },
          async consume() { consumed = true; return true; },
        },
      };
      const path = "/oauth/wecom/complete?handoff=local-test";
      const fromWrongBrowser = await handleLoginRequest(get(path), d);
      assert.equal(fromWrongBrowser?.status, 400);
      assert.equal(consumed, false);
      const result = (await handleLoginRequest(get(path, { cookie: "__teamclu_wecom_nonce=valid-browser" }), d))!;
      assert.equal(result.status, 302);
      const bounce = new URL(result.headers.get("location")!);
      assert.equal(bounce.origin, origin);
      assert.equal(bounce.pathname, APP_AUTH_CALLBACK_PATH);
      assert.equal(bounce.searchParams.get("next"), next);
      const code = bounce.searchParams.get("code")!;
      assert.equal(await consumeAuthCode(code, { appId: APP_ID, redirect: origin, orgId: ORG_ID }), null);
      const ledger = new Set<string>();
      const spend = async (jti: string) => !ledger.has(jti) && !!ledger.add(jti);
      assert.equal(await consumeAuthCode(code, { appId: APP_ID, redirect: "https://wrong.test", orgId: ORG_ID }, spend), null);
      assert.equal(await consumeAuthCode(code, { appId: APP_ID, redirect: origin, orgId: "wrong-org" }, spend), null);
      assert.equal(ledger.size, 0);
      assert.equal((await consumeAuthCode(code, { appId: APP_ID, redirect: origin, orgId: ORG_ID }, spend))?.sub, "established-member");
      __resetSpentCodes();
      assert.equal(await consumeAuthCode(code, { appId: APP_ID, redirect: origin, orgId: ORG_ID }, spend), null);
      const cookies = result.headers.getSetCookie();
      const sessionCookie = cookies.find((cookie) => cookie.startsWith(SSO_COOKIE + "="))!.split(";")[0]!;
      const session = { cookie: sessionCookie, "user-agent": "wxwork/5.0.0" };
      const nextApp = (await handleLoginRequest(get(`/?app=${secondAppId}`, session), d))!;
      assert.equal(new URL(nextApp.headers.get("location")!).pathname, APP_AUTH_CALLBACK_PATH);
      const outside = (await handleLoginRequest(get(`/?app=${outsideAppId}`, { cookie: sessionCookie }), d))!;
      assert.equal(outside.status, 200);
      assert.equal((await handleLoginRequest(get(path, { cookie: "__teamclu_wecom_nonce=valid-browser" }), d))?.status, 400);
    }
  });
});

test("WeCom application login forwards only the verified account email", async () => {
  await withEnv({}, async () => {
    const { wecomApps } = wecomTestFlow();
    const linkedAt = "2026-12-13T04:00:00Z";
    const member = "synthetic-member";
    const app = { ...APP, orgId: ORG_ID, authAudience: "org", authScope: "all", authRules: [] };
    const gate = {
      async resolveRoleIdentities() { return [member]; },
      async resolveVisitorRoles() { return ["member"]; },
      async consumeWecomAppCode() { return true; },
      async checkWecomLink() { return true; },
    };
    for (const [link, verifiedEmail, expected] of [
      [linkedAt, "verified@example.test", "verified@example.test"],
      [linkedAt, null, null],
      [null, "verified@example.test", null],
    ] as const) {
      const fixture = {
        ...deps(),
        wecomApps: {
          ...wecomApps,
          async checkLink() { return true; },
          async verifiedEmail(userId: string) { return userId === member ? verifiedEmail : null; },
          async handoff() {
            return {
              appId: APP_ID, orgId: ORG_ID, tenantId: "bound-corp", origin: ORIGIN, next: flow.next,
              userId: member, mode: "qr" as const, state: "state", linkedAt: link,
              browserHash: "hash", expiresAt: "", callbackAt: "", consumedAt: null, handoffHash: "hash",
            };
          },
          async consume() { return true; },
        },
      };
      const login = await handleLoginRequest(get("/oauth/wecom/complete?handoff=local-test"), fixture);
      assert.equal(login?.status, 302);
      const callback = await applyAuthGate(new Request(login!.headers.get("location")!), app, gate);
      assert.equal(callback.response?.status, 302);
      const cookie = APP_COOKIE + "=" + cookieValue(callback.response!, APP_COOKIE);
      const request = new Request(ORIGIN + flow.next, { headers: { cookie, "x-teamclu-user-email": "caller@example.test" } });
      const outcome = await applyAuthGate(request, app, gate);
      assert.equal(outcome.response, null);
      const upstream: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        return Response.json({
          user: headers.get("x-teamclu-user-id"),
          email: headers.get("x-teamclu-user-email"),
        });
      };
      const response = await proxyToApp(request, "https://upstream.example.test", upstream, outcome.identity);
      assert.deepEqual(await response.json(), { user: member, email: expected });
    }
  });
});

test("old linked WeCom SSO cookies are refreshed before issuing another app code", async () => {
  await withEnv({}, async () => {
    const { wecomApps } = wecomTestFlow();
    const { token } = await mintSsoSession({
      sub: "member", email: "member@teamclu.wecom",
      wecom: { orgId: ORG_ID, tenantId: "bound-corp", linkedAt: "2026-12-13T04:00:00Z" },
    });
    const result = await handleLoginRequest(get("/?app=" + APP_ID, { cookie: SSO_COOKIE + "=" + token }), {
      ...deps(),
      wecomApps: { ...wecomApps, checkLink: async () => true, verifiedEmail: async () => "member@example.test" },
    });
    assert.equal(result?.status, 302);
    const code = new URL(result!.headers.get("location")!).searchParams.get("code")!;
    const claims = await consumeAuthCode(code, { appId: APP_ID, redirect: ORIGIN, orgId: ORG_ID }, async () => true);
    assert.equal(claims?.email, "member@example.test");
    assert.equal((await verifySsoSession(cookieValue(result!, SSO_COOKIE)))?.email, "member@example.test");
  });
});

test("WeCom QR and silent handoff cannot outlive the initiating environment or its session version", async () => {
  await withEnv({}, async () => {
    const initial = "11111111-2222-4333-8444-555555555556";
    const original = { ...APP, initialEnvironmentId: initial, environmentId: initial, sessionVersion: "0" };
    let current: LoginApp = original;
    const { wecomApps, starts } = wecomTestFlow();
    let consumed = 0;
    const d = {
      ...deps({ lookupApp: async () => current }),
      wecomApps: {
        ...wecomApps,
        async handoff(_handoff: string, nonce: string) {
          if (nonce !== starts.at(-1)?.browserNonce && nonce !== "legacy-browser") return null;
          return {
            appId: APP_ID, orgId: ORG_ID, tenantId: "bound-corp", origin: ORIGIN, next: "/",
            userId: "member", mode: "qr" as const, state: "state",
            browserHash: "hash", expiresAt: "", callbackAt: "", consumedAt: null, handoffHash: "hash",
          };
        },
        async consume() { consumed++; return true; },
      },
    };
    const complete = (nonce: string) => handleLoginRequest(get("/oauth/wecom/complete?handoff=test", {
      cookie: "__teamclu_wecom_nonce=" + nonce,
    }), d);
    for (const mode of ["qr", "silent"]) {
      current = original;
      const start = mode === "qr" ? get("/oauth/wecom?app=" + APP_ID) :
        get("/?app=" + APP_ID, { "user-agent": "wxwork/5.0.0" });
      const response = (await handleLoginRequest(start, d))!;
      const nonce = cookieValue(response, "__teamclu_wecom_nonce");
      assert.equal(starts.at(-1)?.mode, mode);
      assert.equal(starts.at(-1)?.browserNonce, nonce);
      assert.equal(await matchesWecomNonce(nonce, { ...original, id: "another-app" }), false);
      assert.equal(await matchesWecomNonce(nonce + "invalid", original), false);
      assert.equal(await matchesWecomNonce(await mintWecomNonce(original, -1), original), false);
      assert.equal(await matchesWecomNonce((await mintSsoSession({ sub: "member", email: "member@example.test" })).token, original), false);
      const before = consumed;
      for (const change of [
        { sessionVersion: "2" }, // freeze and thaw
        { sessionVersion: "1" }, // offline then redeploy
        { environmentId: "rebuilt", initialEnvironmentId: "rebuilt" },
      ]) {
        current = { ...original, ...change };
        const failed = await complete(nonce);
        assert.equal(failed?.status, 400);
        assert.equal(failed?.headers.get("set-cookie"), null);
      }
      assert.equal(consumed, before);
      current = original;
      assert.equal((await complete(nonce))?.status, 302);
      assert.equal(consumed, before + 1);
    }
    assert.equal((await complete("legacy-browser"))?.status, 302);
    current = { ...original, sessionVersion: "1" };
    assert.equal((await complete("legacy-browser"))?.status, 400);
    current = { ...original, environmentId: "secondary" };
    assert.equal((await complete("legacy-browser"))?.status, 400);
  });
});
