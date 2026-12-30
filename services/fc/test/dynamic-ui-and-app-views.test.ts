import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAppDeployDeclaration } from "../src/lib/provisioning/app-runtime-spec.js";
import {
  APP_EMBED_TOKEN_HEADER,
  mintAppEmbedToken,
  verifyAppEmbedToken,
} from "../src/lib/apps-embed-token.js";
import { APP_ACTION_SDK_JS, APP_ACTION_SDK_VERSION } from "../src/lib/apps-action-sdk.js";
import { registerUiTemplates } from "../src/lib/routes/ui-templates.js";
import { registerApps } from "../src/lib/routes/apps.js";
import { applyAuthGate } from "../src/lib/apps-auth-gate.js";

describe("Dynamic UI templates & App views (#2815, #2816)", () => {
  it("parses optional views array in teamclu.app.json", () => {
    const decl = parseAppDeployDeclaration({
      build: { kind: "node", output: "dist" },
      start: { fcRuntime: "custom.debian10", command: ["/var/fc/lang/nodejs20/bin/node"], args: ["server.js"], layers: [], port: 3000 },
      views: [
        {
          id: "customer-detail",
          title: "客户详情",
          description: "CRM 客户档案与回款",
          path: "/customers/:customerId",
          paramsSchema: { type: "object", properties: { customerId: { type: "string" } } },
        },
      ],
    });
    assert.equal(decl.views?.length, 1);
    assert.equal(decl.views?.[0].id, "customer-detail");
    assert.equal(decl.views?.[0].path, "/customers/:customerId");
  });

  it("rejects duplicate or unsafe view paths in teamclu.app.json", () => {
    assert.throws(
      () =>
        parseAppDeployDeclaration({
          build: { kind: "node", output: "dist" },
          start: { fcRuntime: "custom.debian10", command: ["/var/fc/lang/nodejs20/bin/node"], args: ["server.js"], layers: [], port: 3000 },
          views: [{ id: "bad", title: "Bad", path: "//evil.example/x" }],
        }),
      /relative path/,
    );
  });

  it("mints and verifies viewer-scoped embed tokens and rejects mismatched app/org/expiry", () => {
    const env = { APP_EMBED_TOKEN_SECRET: "test-embed-secret-0123456789abcdef" };
    const now = Date.parse("2026-12-30T00:00:00Z");
    const minted = mintAppEmbedToken(
      {
        sub: "user-1",
        email: "alice@example.com",
        orgId: "org-1",
        appId: "app-1",
        viewId: "customer-detail",
        pathPrefix: "/customers",
        roles: ["sales"],
      },
      { ttlSeconds: 300, nowMs: now, env },
    );

    const ok = verifyAppEmbedToken(
      minted.token,
      { appId: "app-1", orgId: "org-1", path: "/customers/C-1024" },
      { nowMs: now + 60_000, env },
    );
    assert.equal(ok?.sub, "user-1");
    assert.equal(ok?.viewId, "customer-detail");

    // Wrong app
    assert.equal(
      verifyAppEmbedToken(minted.token, { appId: "app-2", orgId: "org-1" }, { nowMs: now, env }),
      null,
    );
    // Wrong path prefix
    assert.equal(
      verifyAppEmbedToken(
        minted.token,
        { appId: "app-1", orgId: "org-1", path: "/admin/settings" },
        { nowMs: now, env },
      ),
      null,
    );
    // Expired
    assert.equal(
      verifyAppEmbedToken(
        minted.token,
        { appId: "app-1", orgId: "org-1", path: "/customers/C-1024" },
        { nowMs: now + 400_000, env },
      ),
      null,
    );
  });

  it("admits a valid X-TeamClu-Embed-Token through applyAuthGate with live org role checks", async () => {
    const env = {
      APP_EMBED_TOKEN_SECRET: "test-embed-secret-0123456789abcdef",
      APPS_AUTH_SESSION_SECRET: "test-auth-session-secret-0123456789abcdef",
      LOGIN_DOMAIN: "login.teamclu.cn",
      APPS_PUBLIC_DOMAIN: "apps.teamclu.cn",
    };
    const prevSecret = process.env.APPS_AUTH_SESSION_SECRET;
    process.env.APPS_AUTH_SESSION_SECRET = env.APPS_AUTH_SESSION_SECRET;
    try {
      const now = Date.now();
      const { token } = mintAppEmbedToken(
        {
          sub: "user-viewer",
          email: "viewer@teamclu.cn",
          orgId: "org-1",
          appId: "app-1",
          viewId: "customer-detail",
          pathPrefix: "/customers",
          roles: ["sales"],
        },
        { nowMs: now, env },
      );

      const req = new Request("https://crm.apps.teamclu.cn/customers/C-1024?embed=1", {
        headers: {
          host: "crm.apps.teamclu.cn",
          [APP_EMBED_TOKEN_HEADER]: token,
        },
      });
      const outcome = await applyAuthGate(
        req,
        {
          id: "app-1",
          slug: "crm",
          orgId: "org-1",
          authMode: "platform",
          authAudience: "org",
          authScope: "all",
          authRules: null,
        },
        {
          env,
          resolveRoleIdentities: async () => ["pub-user-1"],
          resolveVisitorRoles: async () => ["sales"],
        },
      );

      assert.equal(outcome.response, null);
      assert.equal(outcome.identity?.userId, "user-viewer");
      assert.equal(outcome.identity?.orgId, "org-1");
      assert.equal(outcome.setCookie, null);
    } finally {
      if (prevSecret === undefined) delete process.env.APPS_AUTH_SESSION_SECRET;
      else process.env.APPS_AUTH_SESSION_SECRET = prevSecret;
    }
  });

  it("ships teamclu.panel bridge in /__teamclu/sdk.js", () => {
    assert.equal(APP_ACTION_SDK_VERSION, "2");
    assert.match(APP_ACTION_SDK_JS, /panel:\s*panel/);
    assert.match(APP_ACTION_SDK_JS, /sendToChat/);
    assert.match(APP_ACTION_SDK_JS, /x-teamclu-embed-token/);
    assert.match(APP_ACTION_SDK_JS, /tc_nonce/);
  });

  it("registers and validates /v1/teams/:teamId/ui-templates CRUD routes", async () => {
    const handlers: Record<string, (ctx: any) => Promise<any>> = {};
    const router = {
      get: (p: string, fn: any) => (handlers[`GET ${p}`] = fn),
      put: (p: string, fn: any) => (handlers[`PUT ${p}`] = fn),
      delete: (p: string, fn: any) => (handlers[`DELETE ${p}`] = fn),
    };
    registerUiTemplates(router);

    const store: any[] = [];
    const repo = {
      listUiTemplates: async () => store,
      upsertUiTemplate: async (teamId: string, input: any) => {
        const row = { id: "tpl-1", teamId, version: 1, updatedAt: "2026-12-30T00:00:00Z", ...input };
        store.push(row);
        return row;
      },
      deleteUiTemplate: async (_teamId: string, slug: string) => {
        const idx = store.findIndex((r) => r.slug === slug);
        if (idx >= 0) store.splice(idx, 1);
      },
    };

    const putRes = await handlers["PUT /v1/teams/:teamId/ui-templates"]({
      params: { teamId: "team-1" },
      json: {
        slug: "crm/customer-detail",
        name: "客户详情",
        specTemplate: { root: "card", elements: { card: { type: "Card", props: {} } } },
      },
      repository: repo,
    });
    assert.equal(putRes.body.slug, "crm/customer-detail");

    const listRes = await handlers["GET /v1/teams/:teamId/ui-templates"]({
      params: { teamId: "team-1" },
      repository: repo,
    });
    assert.equal(listRes.body.items.length, 1);

    await assert.rejects(
      () =>
        handlers["PUT /v1/teams/:teamId/ui-templates"]({
          params: { teamId: "team-1" },
          json: { slug: "INVALID SLUG", name: "Bad", specTemplate: { root: "a", elements: {} } },
          repository: repo,
        }),
      /slug must start/,
    );
  });

  it("lists app views, toggles enabled state for admins, and blocks embed-token when disabled", async () => {
    const handlers: Record<string, (ctx: any) => Promise<any>> = {};
    const register = (method: string) => (path: string, arg2: any, arg3?: any) => {
      handlers[`${method} ${path}`] = typeof arg2 === "function" ? arg2 : arg3;
    };
    const router = {
      get: register("GET"),
      post: register("POST"),
      put: register("PUT"),
      patch: register("PATCH"),
      delete: register("DELETE"),
    };
    registerApps(router, {});

    const view = {
      id: "v-1",
      appId: "app-1",
      viewId: "customer-detail",
      title: "客户工作台",
      description: "查看并编辑客户资料",
      path: "/views/customer/:customerId",
      paramsSchema: {},
      enabled: true,
      updatedAt: "2026-12-30T00:00:00Z",
    };

    const repo = {
      getApp: async () => ({ id: "app-1", orgId: "org-1", canManageDeployment: true }),
      getAppMembership: async () => ({ member: true, userId: "user-1", roles: ["sales"] }),
      listAppViews: async () => [view],
      getAppView: async () => view,
      setAppViewEnabled: async (_appId: string, _viewId: string, enabled: boolean) => {
        view.enabled = enabled;
        return { ...view };
      },
    };

    const listRes = await handlers["GET /v1/apps/:appId/views"]({
      params: { appId: "app-1" },
      repository: repo,
    });
    assert.equal(listRes.body.items.length, 1);
    assert.equal(listRes.body.items[0].viewId, "customer-detail");

    const patchRes = await handlers["PATCH /v1/apps/:appId/views/:viewId"]({
      params: { appId: "app-1", viewId: "customer-detail" },
      json: { enabled: false },
      repository: repo,
    });
    assert.equal(patchRes.body.enabled, false);

    // Non-admin cannot toggle
    await assert.rejects(
      () =>
        handlers["PATCH /v1/apps/:appId/views/:viewId"]({
          params: { appId: "app-1", viewId: "customer-detail" },
          json: { enabled: true },
          repository: {
            ...repo,
            getApp: async () => ({ id: "app-1", orgId: "org-1", canManageDeployment: false }),
          },
        }),
      /app admin required/,
    );

    // Disabled view rejects embed-token minting
    await assert.rejects(
      () =>
        handlers["POST /v1/apps/:appId/views/:viewId/embed-token"]({
          params: { appId: "app-1", viewId: "customer-detail" },
          json: {},
          user: { id: "user-1", email: "a@b.com" },
          repository: repo,
        }),
      /currently disabled/,
    );
  });
});
