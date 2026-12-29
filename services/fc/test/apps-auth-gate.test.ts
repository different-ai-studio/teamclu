import { prepareCronEntry } from "../src/lib/app-environments/cron-entry.js";
import { buildAppAuthInfo } from "../src/lib/apps-auth-info.js";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import { parseAuthRules } from "../src/lib/apps-auth-paths.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_AUTH_CALLBACK_PATH,
  APP_AUTH_LOGOUT_PATH,
  APP_COOKIE,
  APP_RENEW_WINDOW_SECONDS,
  APP_TTL_SECONDS,
  __resetSpentCodes,
  mintAppSession,
  mintAuthCode,
} from "../src/lib/apps-auth-session.js";
import { applyAuthGate, type GateApp, type GateDeps } from "../src/lib/apps-auth-gate.js";
import { proxyToApp } from "../src/lib/apps-vanity.js";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ORG_A = "org-a";
const ORG_B = "org-b";
const ORIGIN = "https://report-11111111.apps.example.com";

const BASE_ENV = {
  APPS_AUTH_SESSION_SECRET: "apps-gate-test-secret-at-least-32-characters",
  APPS_PUBLIC_DOMAIN: "apps.example.com",
  LOGIN_DOMAIN: "login.example.com",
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

const app = (over: Partial<GateApp> = {}): GateApp => ({
  id: APP_ID,
  slug: "report",
  orgId: ORG_A,
  authMode: "platform",
  authAudience: "any",
  authScope: "all",
  authRules: [],
  ...over,
});

/** A `public.users.id`, deliberately NOT the session's `sub`. */
const IDENTITY_IN_ORG_A = "11111111-1111-4111-8111-111111111111";

const deps = (over: Partial<GateDeps> = {}): GateDeps => ({
  // Default: the visitor holds an identity in the app's org. Tests that need
  // an outsider return null.
  resolveRoleIdentities: async () => [IDENTITY_IN_ORG_A],
  // Default: an active org member. Tests that need outsiders pass [].
  resolveVisitorRoles: async () => ["member"],
  secureCookies: true,
  ...over,
});

const req = (path = "/", headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { headers });

async function sessionCookie(appId = APP_ID, ttl = APP_TTL_SECONDS): Promise<string> {
  const { token } = await mintAppSession(
    { sub: "user-1", email: "a@example.com", appId },
    ttl,
  );
  return `${APP_COOKIE}=${token}`;
}

// --- no wall ----------------------------------------------------------------

test("an app without platform auth is proxied untouched", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(req("/x"), app({ authMode: "none" }), deps());
    assert.equal(out.response, null);
    assert.equal(out.identity, null);
    assert.equal(out.setCookie, null);
  });
});

test("the gateway's own paths are claimed even on an app with no wall", async () => {
  // Otherwise a user's route at /__teamclu/auth/callback could impersonate the
  // callback and mint itself a session cookie.
  await withEnv({}, async () => {
    const cb = await applyAuthGate(req(APP_AUTH_CALLBACK_PATH), app({ authMode: "none" }), deps());
    assert.equal(cb.response?.status, 302);
    const out = await applyAuthGate(req(APP_AUTH_LOGOUT_PATH), app({ authMode: "none" }), deps());
    assert.equal(out.response?.status, 302);
  });
});

// --- the redirect to login --------------------------------------------------

test("an unauthenticated visitor is sent to the login service with the flow intact", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(req("/reports?q=1"), app(), deps());
    assert.equal(out.response?.status, 302);
    const location = new URL(out.response!.headers.get("location")!);
    assert.equal(location.host, "login.example.com");
    assert.equal(location.searchParams.get("app"), APP_ID);
    // Must equal what the login service computes, or it refuses the return.
    assert.equal(location.searchParams.get("r"), ORIGIN);
    assert.equal(location.searchParams.get("next"), "/reports?q=1");
  });
});

test("a session for a different app does not open this one", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie("99999999-2222-3333-4444-555555555555");
    const out = await applyAuthGate(req("/", { cookie }), app(), deps());
    assert.equal(out.response?.status, 302, "must fall back to login, not proceed");
    assert.equal(out.identity, null);
  });
});

// --- fail closed on misconfiguration ---------------------------------------

test("an app that cannot run the login flow is refused, never served", async () => {
  // Serving it anyway is precisely the failure this feature exists to remove:
  // an app marked "requires login", public, with the panel calling it protected.
  await withEnv({ LOGIN_DOMAIN: undefined }, async () => {
    const out = await applyAuthGate(req("/"), app(), deps());
    assert.equal(out.response?.status, 503);
    assert.equal(out.identity, null);
  });
  await withEnv({ APPS_PUBLIC_DOMAIN: undefined }, async () => {
    const out = await applyAuthGate(req("/"), app(), deps());
    assert.equal(out.response?.status, 503);
  });
});

// --- audiences --------------------------------------------------------------

test("the any audience admits any signed-in visitor", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "any" }),
      // Would reject if consulted; the any audience must not consult it.
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity?.userId, "user-1");
    assert.equal(out.identity?.orgId, null, "no org was looked up, so none is forwarded");
  });
});

test("the org audience admits a colleague via any roles_users row", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org" }),
      deps({
        resolveRoleIdentities: async () => [IDENTITY_IN_ORG_A],
        resolveVisitorRoles: async () => ["member"],
      }),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity?.orgId, ORG_A);
  });
});

test("roles are graded against verified public user rows, never an unverified auth id", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const seen: Array<{ ids: string[]; org: string }> = [];
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org" }),
      deps({
        resolveRoleIdentities: async () => [IDENTITY_IN_ORG_A],
        resolveVisitorRoles: async (identityIds, orgId) => {
          seen.push({ ids: identityIds, org: orgId });
          return ["member"];
        },
      }),
    );
    assert.equal(out.response, null);
    assert.deepEqual(seen, [{ ids: [IDENTITY_IN_ORG_A], org: ORG_A }]);
    assert.notEqual(IDENTITY_IN_ORG_A, "user-1", "the fixture must not make this pass by accident");
  });
});

test("a required role on the account's second role-bearing row admits the visitor", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const second = "22222222-2222-4222-8222-222222222222";
    const out = await applyAuthGate(
      req("/staff", { cookie }),
      app({ authScope: "paths", authRules: [{ path: "/staff", auth: "required", roles: ["admin"] }] }),
      deps({
        resolveRoleIdentities: async () => [IDENTITY_IN_ORG_A, second],
        resolveVisitorRoles: async (ids) => ids.includes(second) ? ["member", "admin"] : ["member"],
      }),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity?.orgId, ORG_A);

    const missingSecond = await applyAuthGate(
      req("/staff", { cookie }),
      app({ authScope: "paths", authRules: [{ path: "/staff", auth: "required", roles: ["admin"] }] }),
      deps({
        resolveRoleIdentities: async () => [IDENTITY_IN_ORG_A],
        resolveVisitorRoles: async () => ["member"],
      }),
    );
    assert.equal(missingSecond.response?.status, 403);
  });
});

test("an outsider is rejected before their roles are ever read", async () => {
  // Order matters: asking for roles first would query `roles_users` with an
  // auth uid that means nothing in this org, and an accidental hit there would
  // admit someone who holds no identity in the tenant at all.
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    let roleReads = 0;
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org" }),
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => {
          roleReads += 1;
          return ["admin"];
        },
      }),
    );
    assert.equal(out.response?.status, 403);
    assert.equal(roleReads, 0);
  });
});

test("the org audience turns away a user with no org roles with a 403, not a redirect", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org" }),
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    // They ARE logged in; bouncing them to the login page would loop forever.
    assert.equal(out.response?.status, 403);
    assert.equal(out.identity, null);
    assert.match(await out.response!.text(), /当前账号在应用所属组织中没有有效角色/);
  });
});

test("a visitor with no org roles of their own is an outsider", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org" }),
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response?.status, 403);
  });
});

test("an app with no org is an operator fault, not a rejected visitor", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: "org", orgId: null }),
      deps(),
    );
    // 503 with a reason, so nobody hunts for a permissions bug that isn't there.
    assert.equal(out.response?.status, 503);
    assert.match(await out.response!.text(), /未关联组织/);
  });
});

test("an unset audience is read as org, not as open", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/", { cookie }),
      app({ authAudience: null }),
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response?.status, 403, "a missing column must not widen access");
  });
});

// --- per-path audience ------------------------------------------------------

test("a path rule's audience narrows an app that admits anyone", async () => {
  // The app is open to any signed-in user; /admin says employees only. An
  // outsider gets / and is refused /admin, in one request each.
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const outsider = deps({
      resolveRoleIdentities: async () => [],
      resolveVisitorRoles: async () => [],
    });
    const walled = app({
      authAudience: "any",
      authScope: "all",
      authRules: [{ path: "/admin", auth: "required", audience: "org" }],
    });

    const home = await applyAuthGate(req("/", { cookie }), walled, outsider);
    assert.equal(home.response, null, "the app-level audience still admits them here");

    const admin = await applyAuthGate(req("/admin", { cookie }), walled, outsider);
    assert.equal(admin.response?.status, 403);
    assert.equal(admin.identity, null);
  });
});

test("a path rule's audience widens an employees-only app", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const outsider = deps({
      resolveRoleIdentities: async () => [],
      resolveVisitorRoles: async () => [],
    });
    const walled = app({
      authAudience: "org",
      authScope: "all",
      authRules: [{ path: "/portal", auth: "required", audience: "any" }],
    });

    const portal = await applyAuthGate(req("/portal/orders", { cookie }), walled, outsider);
    assert.equal(portal.response, null, "the rule's audience wins on this path");

    const root = await applyAuthGate(req("/", { cookie }), walled, outsider);
    assert.equal(root.response?.status, 403, "and nowhere else");
  });
});

test("a rule that says nothing about audience leaves the app's own value alone", async () => {
  // The compatibility case: every rule written before this feature existed.
  // Reading the absent key as `org` would lock out the visitors an app set to
  // "any signed-in user" is admitting today.
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/reports", { cookie }),
      app({
        authAudience: "any",
        authScope: "all",
        authRules: [{ path: "/reports", auth: "required" }],
      }),
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response, null);
  });
});

test("a public path with a narrower neighbour still serves anonymously", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(
      req("/health"),
      app({
        authAudience: "any",
        authScope: "all",
        authRules: [
          { path: "/health", auth: "public" },
          { path: "/admin", auth: "required", audience: "org" },
        ],
      }),
      deps(),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity, null);
  });
});

// --- per-path roles ---------------------------------------------------------

test("required + roles [admin] admits an admin and denies a member", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const walled = app({
      authAudience: "any",
      authScope: "all",
      authRules: [{ path: "/admin", auth: "required", roles: ["admin"] }],
    });

    const admin = await applyAuthGate(
      req("/admin", { cookie }),
      walled,
      deps({ resolveVisitorRoles: async () => ["admin", "member"] }),
    );
    assert.equal(admin.response, null);
    assert.equal(admin.identity?.userId, "user-1");
    assert.equal(admin.identity?.orgId, ORG_A);

    const member = await applyAuthGate(
      req("/admin", { cookie }),
      walled,
      deps({ resolveVisitorRoles: async () => ["member"] }),
    );
    assert.equal(member.response?.status, 403);
    assert.equal(member.identity, null);
  });
});

test("role denial explains permission for page and API without claiming wrong organization", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    for (const path of ["/staff", "/api/staff/test"]) {
      const gated = app({ authScope: "paths", authRules: [{ path, auth: "required", roles: ["admin"] }] });
      for (const codes of [["member"], []]) {
        const out = await applyAuthGate(req(path, { cookie }), gated,
          deps({ resolveVisitorRoles: async () => codes }));
        assert.equal(out.response?.status, 403);
        assert.equal(out.identity, null);
        const body = await out.response!.text();
        assert.match(body, codes.length ? /当前账号没有访问此页面所需的组织角色/ : /当前账号在应用所属组织中没有有效角色/);
        assert.doesNotMatch(body, /不属于这个应用所在的组织/);
        assert.match(body, codes.length ? /联系管理员/ : /联系组织管理员获取邀请/);
        assert.match(body, /method="post"/);
        assert.match(body, /换一个账号/);
      }
    }
  });
});

test("required + empty roles admits any signed-in visitor", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req("/dash", { cookie }),
      app({
        authAudience: "org",
        authScope: "all",
        authRules: [{ path: "/dash", auth: "required", roles: [] }],
      }),
      // Would reject under org audience; empty roles skips the org check.
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity?.userId, "user-1");
    assert.equal(out.identity?.orgId, null);
  });
});

test("legacy audience org still works via roles_users presence", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const walled = app({
      authAudience: "any",
      authScope: "all",
      authRules: [{ path: "/staff", auth: "required", audience: "org" }],
    });

    const withRole = await applyAuthGate(
      req("/staff", { cookie }),
      walled,
      deps({ resolveVisitorRoles: async () => ["finance"] }),
    );
    assert.equal(withRole.response, null);
    assert.equal(withRole.identity?.orgId, ORG_A);

    const without = await applyAuthGate(
      req("/staff", { cookie }),
      walled,
      deps({ resolveVisitorRoles: async () => [] }),
    );
    assert.equal(without.response?.status, 403);
  });
});

// --- the callback -----------------------------------------------------------

test("a valid code becomes a cookie on this hostname", async () => {
  await withEnv({}, async () => {
    const { token } = await mintAuthCode({
      sub: "user-9",
      email: "nine@example.com",
      appId: APP_ID,
      redirect: ORIGIN,
    });
    const url = `${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(token)}&next=%2Fdash`;
    const out = await applyAuthGate(req(url), app(), deps());
    assert.equal(out.response?.status, 302);
    assert.equal(out.response!.headers.get("location"), `${ORIGIN}/dash`);
    const cookie = out.response!.headers.get("set-cookie")!;
    assert.match(cookie, new RegExp(`^${APP_COOKIE}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);

    // And that cookie really opens the app.
    const token2 = cookie.split(";")[0].split("=")[1];
    const second = await applyAuthGate(
      req("/", { cookie: `${APP_COOKIE}=${token2}` }),
      app(),
      deps(),
    );
    assert.equal(second.response, null);
    assert.equal(second.identity?.email, "nine@example.com");
  });
});

test("a code minted for another origin is refused here", async () => {
  await withEnv({}, async () => {
    const { token } = await mintAuthCode({
      sub: "u",
      email: "e@example.com",
      appId: APP_ID,
      redirect: "https://evil.example.com",
    });
    const out = await applyAuthGate(
      req(`${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(token)}`),
      app(),
      deps(),
    );
    assert.equal(out.response?.status, 400);
    assert.equal(out.response!.headers.get("set-cookie"), null);
  });
});

test("a spent code offers a link rather than bouncing in a loop", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(
      req(`${APP_AUTH_CALLBACK_PATH}?code=nonsense`),
      app(),
      deps(),
    );
    assert.equal(out.response?.status, 400);
    const html = await out.response!.text();
    assert.match(html, /登录已失效/);
    // A link, not a redirect: an automatic bounce could loop forever if the two
    // sides ever disagreed about the signing key.
    assert.match(html, /login\.example\.com/);
  });
});

test("refreshing the callback with a live session just moves on", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const out = await applyAuthGate(
      req(`${APP_AUTH_CALLBACK_PATH}?code=already-used&next=%2Fhome`, { cookie }),
      app(),
      deps(),
    );
    assert.equal(out.response?.status, 302);
    assert.equal(out.response!.headers.get("location"), `${ORIGIN}/home`);
  });
});

test("the callback cannot be used to leave the app", async () => {
  await withEnv({}, async () => {
    const { token } = await mintAuthCode({
      sub: "u",
      email: "e@example.com",
      appId: APP_ID,
      redirect: ORIGIN,
    });
    const out = await applyAuthGate(
      req(`${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(token)}&next=%2F%2Fevil.example.com`),
      app(),
      deps(),
    );
    assert.equal(out.response!.headers.get("location"), `${ORIGIN}/`);
  });
});

// --- logout -----------------------------------------------------------------

test("logout clears this app and hands off to the central logout", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(req(APP_AUTH_LOGOUT_PATH), app(), deps());
    assert.equal(out.response?.status, 302);
    // Both halves matter: dropping only this cookie would leave the SSO cookie
    // alive and the next request would be signed straight back in.
    assert.equal(out.response!.headers.get("location"), "https://login.example.com/logout");
    assert.match(out.response!.headers.get("set-cookie")!, /Max-Age=0/);
  });
});

// --- sliding renewal --------------------------------------------------------

test("a session near expiry is renewed on the way through", async () => {
  await withEnv({}, async () => {
    const nearly = await sessionCookie(APP_ID, APP_RENEW_WINDOW_SECONDS - 60);
    const out = await applyAuthGate(req("/", { cookie: nearly }), app(), deps());
    assert.equal(out.response, null);
    assert.ok(out.setCookie, "an active visitor must not be bounced mid-visit");
    assert.match(out.setCookie!, new RegExp(`^${APP_COOKIE}=`));
  });
});

test("a fresh session is not reissued on every request", async () => {
  await withEnv({}, async () => {
    const fresh = await sessionCookie();
    const out = await applyAuthGate(req("/", { cookie: fresh }), app(), deps());
    assert.equal(out.setCookie, null);
  });
});

// --- identity forwarding (R2) -----------------------------------------------

test("proxyToApp strips client-supplied identity headers", async () => {
  let seen: Headers | null = null;
  const fake = (async (_u: any, init: any) => {
    seen = init.headers as Headers;
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;

  await proxyToApp(
    new Request(`${ORIGIN}/`, {
      headers: {
        "x-teamclu-user-id": "forged",
        "X-Teamclu-User-Email": "forged@example.com",
        "x-teamclu-org-id": "forged-org",
      },
    }),
    "https://up.example",
    fake,
    null,
  );
  // Null identity means the app must see NOTHING, not the caller's own values.
  assert.equal(seen!.get("x-teamclu-user-id"), null);
  assert.equal(seen!.get("x-teamclu-user-email"), null);
  assert.equal(seen!.get("x-teamclu-org-id"), null);
});

test("proxyToApp never forwards Gitea's reverse-proxy identity headers", async () => {
  let seen: Headers | null = null;
  const fake = (async (_u: any, init: any) => {
    seen = init.headers as Headers;
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;

  await proxyToApp(
    new Request(`${ORIGIN}/`, {
      headers: { "X-WEBAUTH-USER": "uadmin", "x-webauth-email": "a@b.c", "x-keep": "1" },
    }),
    "https://up.example",
    fake,
    null,
  );
  assert.equal(seen!.get("x-webauth-user"), null);
  assert.equal(seen!.get("x-webauth-email"), null);
  assert.equal(seen!.get("x-keep"), "1");
});

test("proxyToApp forwards the gateway's identity, overriding any forgery", async () => {
  let seen: Headers | null = null;
  const fake = (async (_u: any, init: any) => {
    seen = init.headers as Headers;
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;

  await proxyToApp(
    new Request(`${ORIGIN}/`, { headers: { "x-teamclu-user-id": "forged" } }),
    "https://up.example",
    fake,
    { userId: "real-user", email: "real@example.com", orgId: ORG_A },
  );
  assert.equal(seen!.get("x-teamclu-user-id"), "real-user");
  assert.equal(seen!.get("x-teamclu-user-email"), "real@example.com");
  assert.equal(seen!.get("x-teamclu-org-id"), ORG_A);
});

// --- path-level scope (批次 3.5) ---------------------------------------------

const scoped = (rules: unknown, scope = "paths") =>
  app({ authScope: scope, authRules: rules });

test("a public path is served to an anonymous visitor", async () => {
  await withEnv({}, async () => {
    const a = scoped([{ path: "/admin", auth: "required" }]);
    const out = await applyAuthGate(req("/pricing"), a, deps());
    assert.equal(out.response, null, "no redirect for a public page");
    assert.equal(out.identity, null);
  });
});

test("a protected path under the paths scope still demands a login", async () => {
  await withEnv({}, async () => {
    const a = scoped([{ path: "/admin", auth: "required" }]);
    const out = await applyAuthGate(req("/admin/users"), a, deps());
    assert.equal(out.response?.status, 302);
    assert.match(out.response!.headers.get("location")!, /login\.example\.com/);
  });
});

test("an exception can open one path under a fully walled app", async () => {
  await withEnv({}, async () => {
    const a = scoped([{ path: "/health", auth: "public" }], "all");
    assert.equal((await applyAuthGate(req("/health"), a, deps())).response, null);
    assert.equal((await applyAuthGate(req("/"), a, deps())).response?.status, 302);
  });
});

test("a signed-in visitor is named to the app on public paths too", async () => {
  // Otherwise a landing page cannot say "welcome back" and the visitor thinks
  // their login was lost.
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const a = scoped([{ path: "/admin", auth: "required" }]);
    const out = await applyAuthGate(req("/", { cookie }), a, deps());
    assert.equal(out.response, null);
    assert.equal(out.identity?.email, "a@example.com");
  });
});

test("a public path names nobody when the visitor would be refused entry", async () => {
  // X-Teamclu-User-Id must carry exactly one meaning wherever it appears:
  // this person satisfies every condition for entering this app. Forwarding an
  // outsider's identity on a public page would quietly break that.
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const a = app({
      authScope: "paths",
      authRules: [{ path: "/admin", auth: "required" }],
      authAudience: "org",
    });
    const out = await applyAuthGate(
      req("/", { cookie }),
      a,
      deps({
        resolveRoleIdentities: async () => [],
        resolveVisitorRoles: async () => [],
      }),
    );
    assert.equal(out.response, null, "the page itself is public, so it is served");
    assert.equal(out.identity, null, "but the app is not told who they are");
  });
});

test("a misconfigured org does not take the public pages down with it", async () => {
  await withEnv({}, async () => {
    const cookie = await sessionCookie();
    const a = app({
      authScope: "paths",
      authRules: [{ path: "/admin", auth: "required" }],
      authAudience: "org",
      orgId: null,
    });
    const d = deps();
    assert.equal((await applyAuthGate(req("/", { cookie }), a, d)).response, null);
    // The protected path still reports the fault rather than admitting anyone.
    assert.equal((await applyAuthGate(req("/admin", { cookie }), a, d)).response?.status, 503);
  });
});

test("path rules cannot expose the gateway's own endpoints", async () => {
  await withEnv({}, async () => {
    const a = scoped([{ path: "/__teamclu", auth: "public" }]);
    const out = await applyAuthGate(req(APP_AUTH_CALLBACK_PATH + "?code=x"), a, deps());
    // Handled by the gateway, never proxied — a rule must not turn the callback
    // into a route the app can answer.
    assert.ok(out.response, "the gateway still owns this path");
    assert.equal(out.identity, null);
  });
});

test("an encoded traversal cannot reach a protected path through a public prefix", async () => {
  await withEnv({}, async () => {
    const a = scoped([{ path: "/admin", auth: "required" }]);
    const out = await applyAuthGate(req("/pricing%2f..%2fadmin"), a, deps());
    assert.equal(out.response?.status, 302, "unreasonable paths are protected");
  });
});

// --- custom domains (批次 4) -------------------------------------------------

const CUSTOM_ORIGIN = "https://shop.example.com";

const onCustom = (path = "/", headers: Record<string, string> = {}) =>
  new Request(`${CUSTOM_ORIGIN}${path}`, { headers });

const boundApp = (verified = "2026-09-08T00:00:00Z") =>
  ({
    ...app(),
    customDomain: "shop.example.com",
    customDomainVerifiedAt: verified,
  }) as any;

test("a visitor on the custom domain is returned to the custom domain", async () => {
  // Sending them back to the vanity name would land the session cookie on a
  // hostname they are not using, and they would be asked to log in again.
  await withEnv({}, async () => {
    const out = await applyAuthGate(onCustom("/reports"), boundApp(), deps());
    const location = new URL(out.response!.headers.get("location")!);
    assert.equal(location.searchParams.get("r"), CUSTOM_ORIGIN);
    assert.equal(location.searchParams.get("next"), "/reports");
  });
});

test("the vanity host still returns to the vanity host", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(req("/reports"), boundApp(), deps());
    const location = new URL(out.response!.headers.get("location")!);
    assert.equal(location.searchParams.get("r"), ORIGIN);
  });
});

test("an unverified domain is not an origin the gate will return to", async () => {
  // It is not served either, so a request arriving on it should not be able to
  // steer the login flow at it.
  await withEnv({}, async () => {
    const out = await applyAuthGate(onCustom("/"), boundApp(null as any), deps());
    const location = new URL(out.response!.headers.get("location")!);
    assert.equal(location.searchParams.get("r"), ORIGIN, "falls back to the vanity origin");
  });
});

test("the callback on a custom domain redeems a code minted for it", async () => {
  await withEnv({}, async () => {
    const { token } = await mintAuthCode({
      sub: "u-5",
      email: "five@example.com",
      appId: APP_ID,
      redirect: CUSTOM_ORIGIN,
    });
    const out = await applyAuthGate(
      onCustom(`${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(token)}&next=%2Fx`),
      boundApp(),
      deps(),
    );
    assert.equal(out.response?.status, 302);
    assert.equal(out.response!.headers.get("location"), `${CUSTOM_ORIGIN}/x`);
    assert.match(out.response!.headers.get("set-cookie")!, new RegExp(`^${APP_COOKIE}=`));
  });
});

// --- fail-safe must not widen ------------------------------------------------

test("an unreadable path does not fall back to auth_audience: any", async () => {
  // resolvePathPolicy deliberately treats an encoded separator as protected.
  // That verdict carries no WHO, and answering it out of `auth_audience` —
  // which the editor writes as `any` — turned the strictest branch into the
  // widest audience: any signed-in visitor, on an app restricted to admins.
  await withEnv({}, async () => {
    const out = await applyAuthGate(
      req("/admin%2e%2e", { cookie: await sessionCookie() }),
      app({
        authAudience: "any",
        authRules: [{ path: "/", auth: "required", roles: ["admin"] }],
      }),
      deps({ resolveVisitorRoles: async () => [] }),
    );
    assert.ok(out.response, "a visitor with no org role must be refused");
    assert.equal(out.response?.status, 403);
    assert.equal(out.identity, null);
  });
});

test("an unreadable rule set does not fall back to auth_audience: any", async () => {
  await withEnv({}, async () => {
    const out = await applyAuthGate(
      req("/", { cookie: await sessionCookie() }),
      app({
        authAudience: "any",
        // `auth` is unusable, so the whole set is unreadable.
        authRules: [{ path: "/", auth: "sometimes" }],
      }),
      deps({ resolveVisitorRoles: async () => [] }),
    );
    assert.ok(out.response);
    assert.equal(out.response?.status, 403);
  });
});

test("an unreadable path still admits a visitor who holds an org role", async () => {
  // Fail-closed, not fail-shut: the fallback is org membership, which is what
  // an unset auth_audience has always meant.
  await withEnv({}, async () => {
    const out = await applyAuthGate(
      req("/admin%2e%2e", { cookie: await sessionCookie() }),
      app({ authAudience: "any", authRules: [{ path: "/", auth: "required", roles: ["admin"] }] }),
      deps({ resolveVisitorRoles: async () => ["member"] }),
    );
    assert.equal(out.response, null);
    assert.equal(out.identity?.userId, "user-1");
  });
});


test("both active aliases redirect protected requests to login", async () => {
  await withEnv({}, async () => {
    const active = app({ appCode: "k7m2q9vx4n8p", usesAppCodeDomain: true });
    for (const origin of [ORIGIN, "https://a-k7m2q9vx4n8p.apps.example.com"]) {
      const out = await applyAuthGate(new Request(origin + "/private"), active, deps());
      assert.equal(out.response?.status, 302);
      const location = new URL(out.response!.headers.get("location")!);
      assert.equal(location.host, "login.example.com");
      assert.equal(location.searchParams.get("r"), origin);
    }
  });
});

test("persisted PATCH/auth-info roundtrip and the same cookie follow current organization roles", async () => {
 await withEnv({}, async () => {
  let stored = app({authScope:"paths",authAudience:"org"});
  let authorized = true;
  const roles = [{id:"r-reviewer",code:"reviewer",name:"Reviewer",status:"active"}];
  const repository = {
   async updateApp(id: string, patch: any) {
    assert.equal(id,APP_ID);
    if (!authorized) throw Object.assign(new Error("app administration forbidden"),{statusCode:403,code:"forbidden"});
    stored = {...stored,...patch,authRules:parseAuthRules(patch.authRules)};
    return structuredClone(stored);
   },
   async getAppAuthInfo(id: string) {
    return buildAppAuthInfo({appId:id,teamId:TEAM_ID,organization:{id:ORG_A,name:"Fixture"},roles,authMode:"platform",authScope:stored.authScope as any,authAudience:stored.authAudience as any,authRules:stored.authRules as any});
   },
  };
  const api = async (method: string, suffix = "", body?: unknown) => handleBusinessApiRequest({
   httpMethod:method,path:`/v1/apps/${APP_ID}${suffix}`,headers:{Authorization:"Bearer fixture-token"},body:body === undefined ? undefined : JSON.stringify(body),
  },{createRepository:()=>repository});
  const save = async (rule: any) => {
   const result = await api("PATCH","",{authRules:[rule]});
   assert.equal(result.statusCode,200,result.body);
   const read = await api("GET","/auth-info");
   assert.equal(read.statusCode,200,read.body);
   const info = JSON.parse(read.body);
   assert.deepEqual(info.authRules,[rule]);
   return info;
  };
  const cookie = await sessionCookie();
  let currentRoles = ["reviewer"];
  const currentDeps = deps({resolveVisitorRoles:async ()=>currentRoles});
  const access = () => applyAuthGate(req("/reports/detail",{cookie}),stored,currentDeps);
  assert.equal((await save({path:"/reports",auth:"required",audience:"org"})).effectivePolicies[1].kind,"any_org_role");
  assert.equal((await access()).response,null);
  assert.equal((await save({path:"/reports",auth:"required",roles:["admin"]})).effectivePolicies[1].kind,"org_roles");
  assert.equal((await access()).response?.status,403);
  await save({path:"/reports",auth:"required",roles:["admin","reviewer"]});
  assert.equal((await access()).response,null);
  currentRoles = []; // Revoked/inactive binding, cookie remains valid.
  assert.equal((await access()).response?.status,403);
  currentRoles = ["future_reviewer"];
  roles.push({id:"r-future",code:"future_reviewer",name:"Future",status:"active"});
  assert.equal((await access()).response?.status,403,"fixed list excludes future roles");
  await save({path:"/reports",auth:"required",audience:"org"});
  assert.equal((await access()).response,null,"dynamic policy includes future roles");
  const before = structuredClone(stored);
  authorized = false;
  assert.equal((await api("PATCH","",{authRules:[{path:"/reports",auth:"public"}]})).statusCode,403);
  assert.deepEqual(stored,before);
  assert.deepEqual(JSON.parse((await api("GET","/auth-info")).body).authRules,before.authRules);
  currentRoles = [];
  assert.equal((await applyAuthGate(req("/reports",{cookie}),{...stored,createdBy:"user-1"} as GateApp,currentDeps)).response?.status,403,"creator metadata grants no site access");
 });
});

test("a WeCom app session remains subject to each protected route's role policy", async () => {
  await withEnv({}, async () => {
    const target = app({ authScope: "paths", authRules: [{ path: "/staff", auth: "required", roles: ["admin"] }] });
    const { token } = await mintAuthCode({
      sub: "wecom-member", email: "wecom-member@teamclu.wecom", appId: APP_ID, redirect: ORIGIN,
      wecom: { orgId: ORG_A, tenantId: "bound-corp" },
    });
    const replayLedger = new Set<string>();
    const gate = deps({
      consumeWecomAppCode: async (jti) => !replayLedger.has(jti) && !!replayLedger.add(jti),
    });
    const callback = `${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(token)}&next=%2Fstaff`;
    const existing = await sessionCookie();
    const current = await applyAuthGate(req(callback + "&login=wecom", { cookie: existing }), target, gate);
    assert.equal(current.response?.status, 302);
    assert.equal(current.response?.headers.get("set-cookie"), null);
    assert.equal(replayLedger.size, 0);
    const signedIn = await applyAuthGate(req(callback), target, gate);
    assert.equal(signedIn.response?.status, 302);
    const cookie = signedIn.response!.headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await applyAuthGate(req(callback), target, gate)).response?.status, 400);

    const blocked = await applyAuthGate(req("/staff", { cookie }), target, gate);
    assert.equal(blocked.response?.status, 403);
    const allowed = await applyAuthGate(req("/staff", { cookie }), target, { ...gate, resolveVisitorRoles: async () => ["admin"] });
    assert.equal(allowed.identity?.userId, "wecom-member");
    const anonymous = await applyAuthGate(req("/public"), target, gate);
    assert.equal(anonymous.response, null);
    assert.equal(anonymous.identity, null);
  });
});

test("revoked WeCom binding rejects both a pending App exchange and a previously issued App cookie", async () => {
  await withEnv({}, async () => {
    const scope = { orgId: ORG_A, tenantId: "bound-corp", linkedAt: "2026-12-13T04:00:00Z" };
    const claims = { sub: "member", email: "member@example.test", appId: APP_ID, wecom: scope };
    const { token } = await mintAppSession(claims);
    const cookie = `${APP_COOKIE}=${token}`;
    let active = true;
    const gate = deps({
      consumeWecomAppCode: async () => true,
      checkWecomLink: async (account, presented) => account === "member" && presented.linkedAt === scope.linkedAt && active,
    });
    const target = app();
    assert.equal((await applyAuthGate(req("/", { cookie }), target, gate)).identity?.userId, "member");

    active = false;
    const revoked = await applyAuthGate(req("/", { cookie }), target, gate);
    assert.equal(revoked.identity, null);
    assert.equal(revoked.response?.status, 302);

    const { token: code } = await mintAuthCode({ ...claims, redirect: ORIGIN });
    const callback = await applyAuthGate(req(`${APP_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(code)}`), target, gate);
    assert.equal(callback.response?.status, 400);
    assert.equal(callback.response?.headers.get("set-cookie"), null);
  });
});

test("WeCom sign-in returns to the original URL and uses the standard permission page", async () => {
  await withEnv({}, async () => {
    const target = { ...app({ authAudience: "org" }), customDomain: "invite.example.com", customDomainVerifiedAt: "2026-12-13" };
    const next = "/reports/day?filter=a%2Bb&repeat=a&repeat=b";
    let joined = false;
    const gate = deps({
      consumeWecomAppCode: async () => true,
      resolveRoleIdentities: async () => joined ? [IDENTITY_IN_ORG_A] : [],
    });
    const restrictedTarget = { ...target,
      authScope: "paths", authRules: [{ path: "/reports", auth: "required", roles: ["admin"] }],
    };

    for (const origin of [ORIGIN, "https://invite.example.com"]) {
      joined = false;
      const { token } = await mintAuthCode({
        sub: "member", email: "member@teamclu.wecom", appId: APP_ID, redirect: origin,
        wecom: { orgId: ORG_A, tenantId: "bound-corp" },
      });
      const query = new URLSearchParams({ code: token, next });
      const callback = await applyAuthGate(new Request(origin + APP_AUTH_CALLBACK_PATH + "?" + query), target, gate);
      assert.equal(callback.response?.status, 302);
      assert.equal(callback.response?.headers.get("location"), origin + next);
      const cookie = callback.response!.headers.get("set-cookie")!.split(";")[0]!;
      const request = () => new Request(origin + next, { headers: { cookie } });

      const denied = await applyAuthGate(request(), target, gate);
      assert.equal(denied.response?.status, 403);
      assert.equal(denied.identity, null);
      const html = await denied.response!.text();
      assert.match(html, /<h1>无权访问<\/h1>/);
      assert.match(html, /请联系组织管理员获取邀请/);
      assert.doesNotMatch(html, /加入组织后访问|已加入，继续访问/);

      joined = true;
      const allowed = await applyAuthGate(request(), target, gate);
      assert.equal(allowed.response, null);
      assert.equal(allowed.identity?.userId, "member");

      const restricted = await applyAuthGate(request(), restrictedTarget, gate);
      assert.equal(restricted.response?.status, 403);
      assert.equal(restricted.identity, null);
      assert.match(await restricted.response!.text(), /当前账号没有访问此页面所需的组织角色/);
    }
  });
});

test("old WeCom app cookies refresh linked visitors and omit unlinked placeholder emails", async () => {
  await withEnv({}, async () => {
    for (const linkedAt of [undefined, "2026-12-13T04:00:00Z"]) {
      const { token } = await mintAppSession({
        sub: "member", email: "member@teamclu.wecom", appId: APP_ID,
        wecom: { orgId: ORG_A, tenantId: "bound-corp", ...(linkedAt ? { linkedAt } : {}) },
      });
      const request = req("/", { cookie: `${APP_COOKIE}=${token}` });
      const outcome = await applyAuthGate(request, app(), deps({ checkWecomLink: async () => true }));
      if (linkedAt) {
        assert.equal(outcome.response?.status, 302);
        assert.equal(new URL(outcome.response!.headers.get("location")!).hostname, "login.example.com");
      } else {
        assert.equal(outcome.identity?.userId, "member");
        const response = await proxyToApp(request, "https://up.example", async (_url, init) =>
          Response.json(new Headers(init?.headers).get("x-teamclu-user-email")), outcome.identity);
        assert.equal(await response.json(), null);
      }
    }
  });
});

test("a1_entry a valid old cookie cannot identify a visitor on a different environment", async () => {
  await withEnv({}, async () => {
    const initialEnvironmentId = "00000000-0000-4000-8000-000000000001";
    const bound = { ...app(), initialEnvironmentId, environmentId: initialEnvironmentId };
    const cookie = await sessionCookie();
    assert.equal((await applyAuthGate(req("/", { cookie }), bound, deps())).identity?.userId, "user-1");
    assert.equal((await applyAuthGate(req("/", { cookie }), { ...bound,
      environmentId: "00000000-0000-4000-8000-000000000002" }, deps())).identity, null);
    for (const bad of [await sessionCookie(APP_ID, -10), await sessionCookie(TEAM_ID)]) {
      assert.equal((await applyAuthGate(req("/", { cookie: bad }), bound, deps())).response?.status, 302);
    }
    const restricted = { ...bound, authAudience: "org" };
    assert.equal((await applyAuthGate(req("/", { cookie }), restricted, deps({ resolveVisitorRoles: async () => [] }))).response?.status, 403);
  });
});

for (const origin of [ORIGIN, "https://a-k7m2q9vx4n8p.apps.example.com", "https://e-0123456789ab.apps.example.com"]) {
  test("a1_entry callback and logout retain deep link on " + origin, async () => {
    await withEnv({}, async () => {
      const id = "00000000-0000-4000-8000-000000000001";
      const bound = { ...app(), functionNamingMode: origin.startsWith("https://e-") ? "environment_code" : "app_code",
        environmentCode: "e-0123456789ab", appCode: "a-k7m2q9vx4n8p", usesAppCodeDomain: true,
        environmentId: id, initialEnvironmentId: id };
      const { token } = await mintAuthCode({ sub: "user-9", email: "nine@example.com", appId: APP_ID, redirect: origin });
      const cb = new Request(origin + APP_AUTH_CALLBACK_PATH + "?code=" + encodeURIComponent(token) + "&next=%2Fdeep%3Fx%3D1");
      const result = await applyAuthGate(cb, bound, deps());
      assert.equal(result.response?.headers.get("location"), origin + "/deep?x=1");
      assert.ok(result.response?.headers.has("set-cookie"));
      const logout = await applyAuthGate(new Request(origin + APP_AUTH_LOGOUT_PATH), bound, deps());
      assert.match(logout.response?.headers.get("set-cookie") ?? "", /Max-Age=0/);
    });
  });
}

test("only a redeemed scheduler request may cross the secondary membership wall", async () => {
  await withEnv({}, async () => {
    let calls = 0;
    const target = app({
      multi: true, environmentId: TEAM_ID, initialEnvironmentId: APP_ID,
      authorizeEntry: async () => false,
      consumeCron: async () => ++calls === 1,
    });
    const headers = { "x-teamclu-cron-job": TEAM_ID };
    await prepareCronEntry(TEAM_ID,APP_ID,TEAM_ID,new URL(ORIGIN+"/scheduled"),"GET",headers);
    const dispatch = () => req("/scheduled", headers);
    assert.equal((await applyAuthGate(dispatch(), {...target,consumeCron:undefined}, deps())).response?.status,403);
    assert.equal((await applyAuthGate(req("/scheduled",{"x-teamclu-cron-entry":"invalid"}),target,deps())).response?.status,403);
    assert.equal((await applyAuthGate(req("/scheduled"), target, deps())).response?.status, 302);
    const ok = await applyAuthGate(dispatch(), target, deps());
    assert.equal(ok.response, null);
    assert.equal(ok.identity, null);
    assert.equal((await applyAuthGate(dispatch(), target, deps())).response?.status, 403);
    assert.equal(calls, 2);
  });
});
