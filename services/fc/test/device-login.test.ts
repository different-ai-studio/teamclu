import { test } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import { createSupabaseAuthRepository } from "../src/lib/supabase-repo.js";
import {
  DEVICE_LOGIN_QR_PREFIX,
  deviceLoginAppUrl,
  deviceLoginQr,
  normalizeDeviceLoginServer,
  sha256Hex,
} from "../src/lib/device-login.js";
import { renderDeviceLoginPage } from "../src/lib/device-login-page.js";
import { createApp } from "../src/app.js";

// Route wiring + repository mapping for the desktop-to-phone QR sign-in. The
// state machine itself is tested in services/supabase/tests/069_device_login.sql.

function deps(repo: any) {
  return {
    createRepository: () => {
      throw new Error("business repo not expected");
    },
    createAuthRepository: () => repo,
  };
}

function call(method: string, path: string, body: unknown, headers: Record<string, string> = {}, repo: any = {}) {
  return handleBusinessApiRequest(
    { httpMethod: method, path, headers, body: body === undefined ? "" : JSON.stringify(body) },
    deps(repo),
  );
}

const SECRET = "A".repeat(43);

test("POST /v1/auth/device-login forwards the bearer", async () => {
  const seen: any[] = [];
  const repo = {
    startDeviceLogin: async (ctx: any) => {
      seen.push(ctx);
      return { id: "l1", qr: `${DEVICE_LOGIN_QR_PREFIX}x`, expiresAt: "2026-12-12T00:02:00Z" };
    },
  };
  const res = await call(
    "POST",
    "/v1/auth/device-login",
    {},
    { authorization: "Bearer jwt", host: "api.teamclu.cn", "x-forwarded-proto": "https" },
    repo,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).id, "l1");
  assert.deepEqual(seen, [{ accessToken: "jwt", origin: "https://api.teamclu.cn" }]);
});

test("desktop routes need a bearer", async () => {
  const repo = {
    startDeviceLogin: async () => assert.fail("must not start"),
    getDeviceLogin: async () => assert.fail("must not read"),
    decideDeviceLogin: async () => assert.fail("must not decide"),
  };
  assert.equal((await call("POST", "/v1/auth/device-login", {}, {}, repo)).statusCode, 401);
  assert.equal((await call("GET", "/v1/auth/device-login/l1", undefined, {}, repo)).statusCode, 401);
  assert.equal((await call("POST", "/v1/auth/device-login/l1/decision", { approve: true }, {}, repo)).statusCode, 401);
});

test("decision wants a boolean and passes it through", async () => {
  const seen: any[] = [];
  const repo = {
    decideDeviceLogin: async (id: string, approve: boolean, matchCode: string | null, ctx: any) => {
      seen.push({ id, approve, matchCode, ctx });
      return { status: approve ? "approved" : "denied", mismatch: false };
    },
  };
  const auth = { authorization: "Bearer jwt" };
  const decide = (body: unknown) => call("POST", "/v1/auth/device-login/l1/decision", body, auth, repo);
  assert.equal((await decide({ approve: "yes" })).statusCode, 400);
  // Approving needs the phone's 2-digit number; a missing one never reaches the DB.
  assert.equal((await decide({ approve: true })).statusCode, 400);
  assert.equal((await decide({ approve: true, matchCode: "4" })).statusCode, 400);
  const denied = await decide({ approve: false, matchCode: "42" });
  assert.equal(JSON.parse(denied.body).status, "denied");
  const approved = await decide({ approve: true, matchCode: " 42 " });
  assert.equal(JSON.parse(approved.body).status, "approved");
  assert.deepEqual(seen, [
    { id: "l1", approve: false, matchCode: null, ctx: { accessToken: "jwt" } },
    { id: "l1", approve: true, matchCode: "42", ctx: { accessToken: "jwt" } },
  ]);
});

test("claim and redeem take no bearer but validate their secrets", async () => {
  const seen: any[] = [];
  const repo = {
    claimDeviceLogin: async (code: string, label: string | null) => {
      seen.push({ code, label });
      return { claimToken: SECRET, displayName: "丽姿", orgName: "百路驰", expiresAt: "t", matchCode: "42" };
    },
    redeemDeviceLogin: async (token: string) => {
      seen.push({ token });
      return { status: "consumed", refreshToken: "rt" };
    },
  };
  assert.equal((await call("POST", "/v1/auth/device-login/claim", { code: "short" }, {}, repo)).statusCode, 400);
  assert.equal((await call("POST", "/v1/auth/device-login/redeem", {}, {}, repo)).statusCode, 400);

  const claimed = await call("POST", "/v1/auth/device-login/claim", { code: SECRET, deviceLabel: "iPhone" }, {}, repo);
  assert.equal(claimed.statusCode, 200);
  assert.equal(JSON.parse(claimed.body).displayName, "丽姿");
  const redeemed = await call("POST", "/v1/auth/device-login/redeem", { claimToken: SECRET }, {}, repo);
  assert.equal(JSON.parse(redeemed.body).refreshToken, "rt");
  assert.deepEqual(seen, [{ code: SECRET, label: "iPhone" }, { token: SECRET }]);
});

function repoWith(rpc: (fn: string, args: any) => any, serviceRpc?: (fn: string, args: any) => any) {
  return createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "anon",
    createClient: () => ({ rpc: async (fn: string, args: any) => rpc(fn, args) }),
    createServiceRoleClient: () => ({ rpc: async (fn: string, args: any) => (serviceRpc ?? rpc)(fn, args) }),
  });
}

test("start stores only the hash of the code it puts in the QR payload", async () => {
  const seen: any[] = [];
  const repo = repoWith((fn, args) => {
    seen.push({ fn, args });
    return { data: [{ id: "l1", expires_at: "2026-12-12T00:02:00Z" }], error: null };
  });
  const out = await repo.startDeviceLogin({ accessToken: "jwt", origin: "https://api.teamclu.cn" });
  const url = new URL(out.qr);
  assert.equal(`${url.origin}${url.pathname}`, "https://api.teamclu.cn/device-login");
  assert.equal(url.searchParams.get("server"), "https://api.teamclu.cn");
  const code = url.searchParams.get("code") ?? "";
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(seen[0].fn, "device_login_start");
  assert.equal(seen[0].args.p_code_hash, sha256Hex(code));
});

test("a support account cannot start (403)", async () => {
  const repo = repoWith(() => ({ data: null, error: { code: "42501", message: "support" } }));
  await assert.rejects(() => repo.startDeviceLogin({ accessToken: "jwt" }), (e: any) => e.statusCode === 403);
});

test("status: no row is 404", async () => {
  const repo = repoWith(() => ({ data: [], error: null }));
  await assert.rejects(() => repo.getDeviceLogin("l1", { accessToken: "jwt" }), (e: any) => e.statusCode === 404);
});

test("claim hashes the code, hands back the claim token, and maps a dead code to 404", async () => {
  const seen: any[] = [];
  const ok = repoWith(
    () => assert.fail("claim must use service_role"),
    (fn, args) => {
      seen.push({ fn, args });
      return { data: [{ display_name: "丽姿", org_name: "百路驰", expires_at: "t", match_code: "42" }], error: null };
    },
  );
  const out = await ok.claimDeviceLogin(SECRET, "iPhone");
  assert.equal(seen[0].args.p_code_hash, sha256Hex(SECRET));
  assert.equal(seen[0].args.p_claim_hash, sha256Hex(out.claimToken));
  assert.equal(seen[0].args.p_device_label, "iPhone");
  assert.equal(out.displayName, "丽姿");
  assert.equal(out.matchCode, "42");

  const dead = repoWith(() => ({}), () => ({ data: null, error: { code: "P0002", message: "expired" } }));
  await assert.rejects(() => dead.claimDeviceLogin(SECRET, null), (e: any) => e.statusCode === 404);
});

test("redeem maps status and refresh token", async () => {
  const repo = repoWith(
    () => assert.fail("redeem must use service_role"),
    (fn, args) => {
      assert.equal(fn, "device_login_redeem");
      assert.equal(args.p_claim_hash, sha256Hex(SECRET));
      return { data: [{ status: "consumed", refresh_token: "rt" }], error: null };
    },
  );
  assert.deepEqual(await repo.redeemDeviceLogin(SECRET), { status: "consumed", refreshToken: "rt" });
});

test("without a public origin the QR payload falls back to the app scheme", () => {
  assert.equal(deviceLoginQr(SECRET, null), `${DEVICE_LOGIN_QR_PREFIX}${SECRET}`);
  assert.equal(
    deviceLoginQr(SECRET, "https://teamclu.mx5.cn/"),
    `https://teamclu.mx5.cn/device-login?code=${SECRET}&server=https%3A%2F%2Fteamclu.mx5.cn`,
  );
  assert.equal(
    deviceLoginAppUrl(SECRET, "https://teamclu.mx5.cn/"),
    `${DEVICE_LOGIN_QR_PREFIX}${SECRET}&server=https%3A%2F%2Fteamclu.mx5.cn`,
  );
  assert.equal(deviceLoginAppUrl(SECRET, "javascript:alert(1)"), `${DEVICE_LOGIN_QR_PREFIX}${SECRET}`);
  assert.equal(normalizeDeviceLoginServer("https://user:pass@teamclu.mx5.cn"), null);
  assert.equal(normalizeDeviceLoginServer("https://teamclu.mx5.cn/api/?x=1#y"), "https://teamclu.mx5.cn/api");
});

test("landing page: browsers get an open-app link, WeChat gets instructions only", () => {
  const safari = renderDeviceLoginPage({ code: SECRET, userAgent: "Mozilla/5.0 (iPhone) Safari/604.1" });
  assert.equal(safari.status, 200);
  assert.ok(safari.html.includes(`href="${DEVICE_LOGIN_QR_PREFIX}${SECRET}"`));

  const safariWithServer = renderDeviceLoginPage({
    code: SECRET,
    server: "https://teamclu.mx5.cn/",
    userAgent: "Mozilla/5.0 (iPhone) Safari/604.1",
  });
  assert.equal(safariWithServer.status, 200);
  assert.ok(
    safariWithServer.html.includes(
      `href="${DEVICE_LOGIN_QR_PREFIX}${SECRET}&amp;server=https%3A%2F%2Fteamclu.mx5.cn"`,
    ),
  );

  const wechat = renderDeviceLoginPage({ code: SECRET, userAgent: "Mozilla/5.0 (iPhone) MicroMessenger/8.0.50" });
  assert.equal(wechat.status, 200);
  assert.ok(!wechat.html.includes(DEVICE_LOGIN_QR_PREFIX), "no custom-scheme link inside WeChat");
  assert.ok(wechat.html.includes("扫码登录"));

  const wecom = renderDeviceLoginPage({ code: SECRET, userAgent: "Mozilla/5.0 wxwork/4.1.30 MicroMessenger/7.0.1" });
  assert.ok(!wecom.html.includes(DEVICE_LOGIN_QR_PREFIX));

  const bad = renderDeviceLoginPage({ code: "<script>", userAgent: "Safari" });
  assert.equal(bad.status, 404);
  assert.ok(!bad.html.includes("<script>"));
});

test("GET /device-login serves the landing page without touching any repository", async () => {
  const app = createApp({
    createRepository: () => {
      throw new Error("no repository for the landing page");
    },
    createAuthRepository: () => {
      throw new Error("no repository for the landing page");
    },
  } as any);
  const res = await app.request(`/device-login?code=${SECRET}`, { headers: { "user-agent": "Safari" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok((await res.text()).includes(`${DEVICE_LOGIN_QR_PREFIX}${SECRET}`));

  const fromOrigin = await app.request(`/device-login?code=${SECRET}`, {
    headers: { "user-agent": "Safari", host: "teamclu.mx5.cn", "x-forwarded-proto": "https" },
  });
  assert.equal(fromOrigin.status, 200);
  assert.ok(
    (await fromOrigin.text()).includes(
      `href="${DEVICE_LOGIN_QR_PREFIX}${SECRET}&amp;server=https%3A%2F%2Fteamclu.mx5.cn"`,
    ),
  );

  const fromQuery = await app.request(
    `/device-login?code=${SECRET}&server=${encodeURIComponent("https://api.dev.teamclu.cn")}`,
    { headers: { "user-agent": "Safari", host: "teamclu.mx5.cn", "x-forwarded-proto": "https" } },
  );
  assert.equal(fromQuery.status, 200);
  assert.ok(
    (await fromQuery.text()).includes(
      `href="${DEVICE_LOGIN_QR_PREFIX}${SECRET}&amp;server=https%3A%2F%2Fapi.dev.teamclu.cn"`,
    ),
  );

  const invalidQueryFallsBackToOrigin = await app.request(
    `/device-login?code=${SECRET}&server=${encodeURIComponent("javascript:alert(1)")}`,
    { headers: { "user-agent": "Safari", host: "teamclu.mx5.cn", "x-forwarded-proto": "https" } },
  );
  assert.equal(invalidQueryFallsBackToOrigin.status, 200);
  const invalidHtml = await invalidQueryFallsBackToOrigin.text();
  assert.ok(
    invalidHtml.includes(`href="${DEVICE_LOGIN_QR_PREFIX}${SECRET}&amp;server=https%3A%2F%2Fteamclu.mx5.cn"`),
  );
  assert.ok(!invalidHtml.includes("javascript"));
});

test("a wrong number comes back as denied with mismatch", async () => {
  const seen: any[] = [];
  const repo = repoWith((fn, args) => {
    seen.push({ fn, args });
    return { data: "mismatch", error: null };
  });
  assert.deepEqual(await repo.decideDeviceLogin("l1", true, "42", { accessToken: "jwt" }), {
    status: "denied",
    mismatch: true,
  });
  assert.deepEqual(seen[0].args, { p_id: "l1", p_approve: true, p_match_code: "42" });
});
