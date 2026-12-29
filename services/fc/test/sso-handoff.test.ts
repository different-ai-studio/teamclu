import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import {
  createSsoService,
  SsoTenantNotBoundError,
  type HandoffPayload,
  type SsoBinding,
  type SsoFlow,
  type SsoStore,
} from "../src/lib/sso/sso-service.js";
import { readHandoffSsoConfig } from "../src/lib/sso/from-env.js";
import { createSupabaseSsoStore } from "../src/lib/sso/supabase-store.js";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import { createApp } from "../src/app.js";

function handoffMemoryStore(opts: { nowMs?: () => number } = {}) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const flows = new Map<string, SsoFlow & { codeHash: string }>();
  const bindings = new Map<string, SsoBinding>();
  const identities = new Map<string, { userId: string; orgId: string }>();
  const minted: string[] = [];

  const store: SsoStore = {
    async saveSuiteTicket() {},
    async loadSuiteTicket() { return null; },
    async createFlow() {},
    async getFlow() { return null; },
    async completeLoginFlow() { return false; },
    async consumeLoginCode() { return null; },
    async consumeInstallFlow() { return null; },
    async consumeDirectoryFlow() { return null; },
    async createHandoffFlow(f) {
      flows.set(f.codeHash, {
        state: f.state,
        provider: f.provider,
        kind: "handoff",
        redirect: null,
        codeChallenge: null,
        orgId: f.orgId,
        requestedBy: null,
        userId: null,
        payload: f.payload,
        expiresAt: f.expiresAt,
        consumedAt: null,
        codeHash: f.codeHash,
      });
    },
    async getHandoffByCodeHash(codeHash) {
      return flows.get(codeHash) ?? null;
    },
    async consumeHandoffCode(codeHash) {
      const f = flows.get(codeHash);
      if (!f || f.kind !== "handoff" || f.consumedAt) return null;
      if (Date.parse(f.expiresAt) <= nowMs()) return null;
      f.consumedAt = new Date(nowMs()).toISOString();
      return f;
    },
    async ensureHandoffIdentity(args) {
      const bKey = `${args.provider}:${args.tenantId}`;
      let binding = bindings.get(bKey);
      let provisionedOrg = false;
      if (!binding) {
        if (args.role !== "owner" && args.role !== "admin") {
          throw new SsoTenantNotBoundError("this organization is not connected to TeamClu yet");
        }
        const newOrgId = crypto.randomUUID();
        binding = {
          provider: args.provider,
          tenantId: args.tenantId,
          orgId: newOrgId,
          tenantName: args.tenantName,
          createdAt: new Date(nowMs()).toISOString(),
        };
        bindings.set(bKey, binding);
        provisionedOrg = true;
      }
      const iKey = `${args.provider}:${args.tenantId}:${args.subject}:${binding.orgId}`;
      let identity = identities.get(iKey);
      if (!identity) {
        identity = { userId: crypto.randomUUID(), orgId: binding.orgId };
        identities.set(iKey, identity);
      }
      return { userId: identity.userId, orgId: identity.orgId, provisionedOrg };
    },
    async sweepExpiredFlows() {},
    async ensureIdentity() { throw new Error("unused"); },
    async mintSession(userId) {
      minted.push(userId);
      return `rt-${userId}`;
    },
    async bindingForOrg() { return null; },
    async bindingForTenant(provider, tenantId) { return bindings.get(`${provider}:${tenantId}`) ?? null; },
    async listBindings() { return [...bindings.values()]; },
    async saveBinding() {},
    async deleteBinding() {},
    async getDirectoryApp() { return null; },
    async directoryAppForAuthCorp() { return null; },
    async saveDirectoryApp() {},
    async rotateDirectoryAppSecret() { return false; },
    async recordDirectoryCheck() {},
    async deleteDirectoryApp() {},
    async identitiesNeedingName() { return []; },
    async applyDirectoryName() { return false; },
    async resolveOrgManager() { throw new Error("unused"); },
  };

  return { store, flows, bindings, identities, minted };
}

// ── env parsing ───────────────────────────────────────────────────────────

test("readHandoffSsoConfig parses single and rotated secret arrays, ignores invalid JSON", () => {
  assert.equal(readHandoffSsoConfig({}), null);
  assert.equal(readHandoffSsoConfig({ SSO_HANDOFF_PARTNER_SECRETS: "{not-json" }), null);
  assert.equal(readHandoffSsoConfig({ SSO_HANDOFF_PARTNER_SECRETS: "[]" }), null);
  assert.equal(readHandoffSsoConfig({ SSO_HANDOFF_PARTNER_SECRETS: '{"betly":[]}' }), null);

  const single = readHandoffSsoConfig({
    SSO_HANDOFF_PARTNER_SECRETS: '{"betly":"sec-1"}',
    AUTH_BASE_URL: "https://api.teamclu.cn",
  });
  assert.deepEqual(single?.partnerSecrets, { betly: ["sec-1"] });
  assert.equal(single?.publicOrigin, "https://api.teamclu.cn");

  const rotated = readHandoffSsoConfig({
    SSO_HANDOFF_PARTNER_SECRETS: '{"Betly":["sec-2","sec-1"]}',
  });
  assert.deepEqual(rotated?.partnerSecrets, { betly: ["sec-2", "sec-1"] });
});

// ── service lifecycle ─────────────────────────────────────────────────────

test("handoff: fail-fast on unbound member, JIT provision on admin, reuse on repeat & migrated users", async () => {
  let now = Date.parse("2026-12-24T09:00:00.000Z");
  const { store, bindings, identities, minted } = handoffMemoryStore({ nowMs: () => now });
  const svc = createSsoService({
    store,
    handoff: {
      partnerSecrets: { betly: ["secret-v2", "secret-v1"] },
      publicOrigin: "https://api.teamclu.cn",
    },
    refreshSession: async (rt) => ({ access_token: `at:${rt}`, refresh_token: rt, token_type: "bearer" }),
    nowMs: () => now,
    background: () => {},
  });

  // 1. Invalid / missing partner bearer rejected with 401
  await assert.rejects(
    () => svc.createHandoff({
      provider: "betly", bearerToken: "wrong", tenantId: "org-new", tenantName: "New Gym",
      subject: "u-owner", role: "owner", requestOrigin: null,
    }),
    (e: any) => e.statusCode === 401 && e.code === "unauthorized",
  );

  // 2. Unbound tenant + member fails fast at mint time with 403 org_not_connected
  await assert.rejects(
    () => svc.createHandoff({
      provider: "betly", bearerToken: "secret-v1", tenantId: "org-new", tenantName: "New Gym",
      subject: "u-member", role: "member", requestOrigin: null,
    }),
    (e: any) => e.statusCode === 403 && e.code === "org_not_connected",
  );

  // 3. Unbound tenant + admin succeeds (using rotated v2 secret), produces official short deeplink
  const issued = await svc.createHandoff({
    provider: "betly",
    bearerToken: "secret-v2",
    tenantId: "org-new",
    tenantName: "New Climbing Gym",
    subject: "u-owner",
    role: "admin",
    displayName: "Alice",
    mobile: "13800138000",
    requestOrigin: "https://api.teamclu.cn",
  });
  assert.equal(issued.willProvisionOrg, true);
  assert.equal(issued.deeplink, `teamclu://login?code=${encodeURIComponent(issued.code)}`);
  assert.equal(issued.webUrl, `https://api.teamclu.cn/login/${encodeURIComponent(issued.code)}`);

  // 4. Preview is read-only (can be called repeatedly without consuming)
  const p1 = await svc.previewHandoff({ code: issued.code });
  const p2 = await svc.previewHandoff({ code: issued.code });
  assert.equal(p1.orgName, "New Climbing Gym");
  assert.equal(p1.displayName, "Alice");
  assert.equal(p1.willProvisionOrg, true);
  assert.equal(p2.orgName, p1.orgName);

  // 5. Redeem atomically consumes code, JIT-provisions org, returns GoTrue session
  const session = await svc.redeemHandoff({ code: issued.code });
  assert.equal(session.token_type, "bearer");
  assert.equal(minted.length, 1);
  assert.ok(bindings.has("betly:org-new"));

  // 6. Second redeem / preview on same code returns 410 handoff_used
  await assert.rejects(
    () => svc.redeemHandoff({ code: issued.code }),
    (e: any) => e.statusCode === 410 && e.code === "handoff_used",
  );
  await assert.rejects(
    () => svc.previewHandoff({ code: issued.code }),
    (e: any) => e.statusCode === 410 && e.code === "handoff_used",
  );

  // 7. Now that org-new is bound, a regular member can mint & redeem into the same org
  const memberIssued = await svc.createHandoff({
    provider: "betly", bearerToken: "secret-v1", tenantId: "org-new", tenantName: "New Climbing Gym",
    subject: "u-member", role: "member", displayName: "Bob", requestOrigin: null,
  });
  assert.equal(memberIssued.willProvisionOrg, false);
  const memberSession = await svc.redeemHandoff({ code: memberIssued.code });
  assert.equal(memberSession.token_type, "bearer");
  assert.equal(minted.length, 2);
  assert.notEqual(minted[0], minted[1]);

  // 8. Migrated legacy user with pre-seeded binding + identity resolves exact original UUID
  const legacyOrgId = "11111111-1111-4111-8111-111111111111";
  const legacyUserId = "22222222-2222-4222-8222-222222222222";
  bindings.set(`betly:${legacyOrgId}`, {
    provider: "betly", tenantId: legacyOrgId, orgId: legacyOrgId, tenantName: "Legacy Gym",
    createdAt: new Date(now).toISOString(),
  });
  identities.set(`betly:${legacyOrgId}:${legacyUserId}:${legacyOrgId}`, {
    userId: legacyUserId, orgId: legacyOrgId,
  });
  const legacyIssued = await svc.createHandoff({
    provider: "betly", bearerToken: "secret-v2", tenantId: legacyOrgId, tenantName: "Legacy Gym",
    subject: legacyUserId, role: "member", displayName: "Old Staff", requestOrigin: null,
  });
  const legacySession = await svc.redeemHandoff({ code: legacyIssued.code });
  assert.equal(legacySession.refresh_token, `rt-${legacyUserId}`);

  // 9. Expired code returns 410 handoff_expired
  const expIssued = await svc.createHandoff({
    provider: "betly", bearerToken: "secret-v2", tenantId: legacyOrgId,
    subject: "u-exp", role: "member", requestOrigin: null,
  });
  now += 4 * 60 * 1000;
  await assert.rejects(
    () => svc.redeemHandoff({ code: expIssued.code }),
    (e: any) => e.statusCode === 410 && e.code === "handoff_expired",
  );
  await assert.rejects(
    () => svc.previewHandoff({ code: expIssued.code }),
    (e: any) => e.statusCode === 410 && e.code === "handoff_expired",
  );
});

test("handoff: per-subject mint rate limit enforces 429", async () => {
  const now = Date.parse("2026-12-24T09:00:00.000Z");
  const { store, bindings } = handoffMemoryStore({ nowMs: () => now });
  bindings.set("betly:t1", {
    provider: "betly", tenantId: "t1", orgId: "00000000-0000-4000-8000-000000000001",
    tenantName: "Gym 1", createdAt: new Date(now).toISOString(),
  });
  const svc = createSsoService({
    store,
    handoff: { partnerSecrets: { betly: ["sec"] } },
    refreshSession: async (rt) => ({ access_token: "at", refresh_token: rt }),
    nowMs: () => now,
    background: () => {},
  });

  for (let i = 0; i < 5; i++) {
    await svc.createHandoff({
      provider: "betly", bearerToken: "sec", tenantId: "t1", subject: "u1", role: "member", requestOrigin: null,
    });
  }
  await assert.rejects(
    () => svc.createHandoff({
      provider: "betly", bearerToken: "sec", tenantId: "t1", subject: "u1", role: "member", requestOrigin: null,
    }),
    (e: any) => e.statusCode === 429 && e.code === "rate_limited",
  );
});

// ── HTTP routes + /login/:code landing page ───────────────────────────────

test("HTTP routes (/v1/auth/sso/betly/handoff, /preview, /redeem) and /login/:code landing page", async () => {
  const { store } = handoffMemoryStore();
  const svc = createSsoService({
    store,
    handoff: {
      partnerSecrets: { betly: ["s2s-secret"] },
      publicOrigin: "https://api.teamclu-dev.ucar.cc",
    },
    refreshSession: async (rt) => ({ access_token: `at-${rt}`, refresh_token: rt }),
    background: () => {},
  });
  const authRepo = { ssoService: () => svc };
  const factory = () => ({ auth: authRepo });

  // S2S mint via route
  const mintRes = await handleBusinessApiRequest(
    {
      httpMethod: "POST",
      path: "/v1/auth/sso/betly/handoff",
      headers: {
        authorization: "Bearer s2s-secret",
        "content-type": "application/json",
        host: "api.teamclu-dev.ucar.cc",
      },
      body: JSON.stringify({
        tenantId: "org-1",
        tenantName: "Rock <Gym>",
        subject: "u-1",
        role: "owner",
        displayName: "Jane <Owner>",
      }),
    },
    { createAuthRepository: () => authRepo, createRepository: factory },
  );
  assert.equal(mintRes.statusCode, 200);
  const minted = JSON.parse(mintRes.body);
  assert.equal(minted.willProvisionOrg, true);
  // Non-official origin includes cloud_api_url in deeplink
  assert.match(minted.deeplink, /^teamclu:\/\/login\?code=.*&cloud_api_url=https%3A%2F%2Fapi\.teamclu-dev\.ucar\.cc$/);

  // Preview via /v1/auth/sso/handoff/preview
  const previewRes = await handleBusinessApiRequest(
    {
      httpMethod: "GET",
      path: "/v1/auth/sso/handoff/preview",
      queryParameters: { code: minted.code },
      headers: {},
    },
    { createAuthRepository: () => authRepo, createRepository: factory },
  );
  assert.equal(previewRes.statusCode, 200);
  assert.equal(previewRes.headers["cache-control"], "no-store");
  const preview = JSON.parse(previewRes.body);
  assert.equal(preview.orgName, "Rock <Gym>");
  assert.equal(preview.displayName, "Jane <Owner>");
  assert.equal(preview.deeplink, undefined);

  // Public landing page GET /login/:code escapes HTML, sets no-store, and does NOT consume code
  const app = createApp({
    createAuthRepository: () => authRepo,
    createRepository: factory,
  });
  const pageRes = await app.request(`https://api.teamclu-dev.ucar.cc/login/${encodeURIComponent(minted.code)}`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("cache-control"), "no-store");
  const html = await pageRes.text();
  assert.ok(html.includes("Rock &lt;Gym&gt;"));
  assert.ok(html.includes("Jane &lt;Owner&gt;"));
  assert.ok(!html.includes("Rock <Gym>"));

  // Code is still redeemable after landing page visit
  const redeemRes = await handleBusinessApiRequest(
    {
      httpMethod: "POST",
      path: "/v1/auth/sso/handoff/redeem",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: minted.code }),
    },
    { createAuthRepository: () => authRepo, createRepository: factory },
  );
  assert.equal(redeemRes.statusCode, 200);
  const sess = JSON.parse(redeemRes.body);
  assert.ok(sess.access_token.startsWith("at-rt-"));

  // Landing page now answers 410 after code is consumed
  const usedPageRes = await app.request(`https://api.teamclu-dev.ucar.cc/login/${encodeURIComponent(minted.code)}`);
  assert.equal(usedPageRes.status, 410);
});

// ── Supabase store auth-boundary orchestration ────────────────────────────

test("createSupabaseSsoStore.ensureHandoffIdentity creates new auth users via GoTrue Admin API and cleans up races/errors", async () => {
  const createdEmails: string[] = [];
  const deletedUserIds: string[] = [];
  let rpcMode: "existing" | "new" | "race" | "attach_error" = "existing";

  const fakeAdmin = {
    auth: {
      admin: {
        async createUser(args: any) {
          createdEmails.push(args.email);
          return { data: { user: { id: "new-auth-uid" } }, error: null };
        },
        async deleteUser(id: string) {
          deletedUserIds.push(id);
          return { data: {}, error: null };
        },
      },
    },
    async rpc(fn: string, params: Record<string, unknown>) {
      if (fn === "prepare_handoff_org") {
        if (rpcMode === "existing") {
          return {
            data: [{ org_id: "org-1", existing_user_id: "existing-uid", provisioned_org: false }],
            error: null,
          };
        }
        return {
          data: [{ org_id: "org-1", existing_user_id: null, provisioned_org: rpcMode === "new" }],
          error: null,
        };
      }
      if (fn === "attach_handoff_identity") {
        if (rpcMode === "attach_error") {
          return { data: null, error: { code: "23505", message: "boom" } };
        }
        if (rpcMode === "race") {
          return { data: [{ user_id: "winner-uid", attached: false }], error: null };
        }
        assert.equal(params.p_user_id, "new-auth-uid");
        return { data: [{ user_id: "new-auth-uid", attached: true }], error: null };
      }
      throw new Error(`unexpected rpc ${fn}`);
    },
  };

  const store = createSupabaseSsoStore({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "pub",
    serviceRoleKey: "srv",
    createClient: () => fakeAdmin,
  });

  // 1. Existing / migrated user: 1 RPC, never calls GoTrue createUser
  rpcMode = "existing";
  const r1 = await store.ensureHandoffIdentity!({
    provider: "betly", tenantId: "t1", tenantName: "Gym", subject: "s1", role: "member",
  });
  assert.deepEqual(r1, { userId: "existing-uid", orgId: "org-1", provisionedOrg: false });
  assert.equal(createdEmails.length, 0);

  // 2. New user: prepare_handoff_org -> GoTrue createUser -> attach_handoff_identity
  rpcMode = "new";
  const r2 = await store.ensureHandoffIdentity!({
    provider: "betly", tenantId: "t1", tenantName: "Gym", subject: "s2", role: "admin",
  });
  assert.deepEqual(r2, { userId: "new-auth-uid", orgId: "org-1", provisionedOrg: true });
  assert.equal(createdEmails.length, 1);
  assert.match(createdEmails[0], /@teamclu\.betly$/);
  assert.equal(deletedUserIds.length, 0);

  // 3. Concurrent race: returns winner and deletes unused GoTrue account
  rpcMode = "race";
  const r3 = await store.ensureHandoffIdentity!({
    provider: "betly", tenantId: "t1", tenantName: "Gym", subject: "s2", role: "admin",
  });
  assert.deepEqual(r3, { userId: "winner-uid", orgId: "org-1", provisionedOrg: false });
  assert.deepEqual(deletedUserIds, ["new-auth-uid"]);

  // 4. Attach error: deletes orphan GoTrue account and throws
  rpcMode = "attach_error";
  await assert.rejects(
    () => store.ensureHandoffIdentity!({
      provider: "betly", tenantId: "t1", tenantName: "Gym", subject: "s3", role: "member",
    }),
    (e: any) => e.statusCode === 500,
  );
  assert.deepEqual(deletedUserIds, ["new-auth-uid", "new-auth-uid"]);
});
