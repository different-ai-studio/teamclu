/**
 * Partner Capability Packs protocol tests (Phase A1-a, #2911).
 *
 * Covers:
 *   1. Partner publish S2S auth (dual-key rotation, 401/501, isolation from handoff secret).
 *   2. Validation guardrails (allowed_npm_scopes, forbidden runtimeEnv keys, 6 skill fields).
 *   3. Partner skill publish, pack upsert, monotonic revision rollback.
 *   4. Public marketplace visibility isolation (partner skills never leak).
 *   5. Team-side projection across ALL teams of a bound org + read-only protection.
 *   6. Handoff opaque connectorBootstrap (cross-partner check, hidden in preview, wiped on redeem).
 *   7. HTTP route wiring via handleBusinessApiRequest for /v1/partners/:provider/*.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import { assertPartnerPublishAuthorized, readPartnerPublishSecrets } from "../src/lib/partner-auth.js";
import {
  assertAllowedNpmPackage,
  readConnectorBootstrap,
  readPartnerKnowledgeMount,
  readPartnerKnowledgeSeed,
  readPartnerPackUiTemplate,
  readRuntimeEnv,
} from "../src/lib/validation/partner-packs.js";
import {
  makePartnerPacksRepo,
  resolveTeamPartnerPacks,
} from "../src/lib/supabase-repo/partner-packs.js";
import { makeCapabilityPacksRepo } from "../src/lib/supabase-repo/capability-packs.js";
import { makeSupabaseMarketplaceMethods } from "../src/lib/supabase-repo/marketplace.js";
import { createUiTemplatesRepo } from "../src/lib/supabase-repo/ui-templates.js";
import { createSsoService, type HandoffPayload, type SsoBinding, type SsoFlow, type SsoStore } from "../src/lib/sso/sso-service.js";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";

// ── Minimal in-memory Supabase table stub ───────────────────────────────────

function createMemorySupabase() {
  const tables: Record<string, any[]> = {
    partners: [
      {
        provider: "betly",
        display_name: "Betly",
        status: "active",
        allowed_npm_scopes: ["@betly/cli"],
      },
      {
        provider: "acme-erp",
        display_name: "Acme ERP",
        status: "active",
        allowed_npm_scopes: ["@acme/"],
      },
    ],
    teams: [
      { id: "team-betly-1", oid: "org-betly" },
      { id: "team-betly-2", oid: "org-betly" },
      { id: "team-other-1", oid: "org-other" },
    ],
    sso_org_bindings: [
      { provider: "betly", tenant_id: "betly-org-1", org_id: "org-betly", tenant_name: "香蕉攀岩" },
    ],
    marketplace_skills: [],
    marketplace_skill_versions: [],
    partner_capability_packs: [],
    partner_capability_pack_skills: [],
    partner_capability_pack_connectors: [],
    partner_capability_pack_revisions: [],
    team_capability_packs: [],
    team_capability_pack_skills: [],
    team_capability_pack_connectors: [],
    team_capability_pack_installs: [],
    team_skills: [],
    ui_templates: [],
    team_applied_knowledge_seeds: [],
  };

  let seq = 1;
  const nextId = (prefix: string) =>
    `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;

  function from(table: string) {
    const rows = () => {
      if (!tables[table]) tables[table] = [];
      return tables[table];
    };

    const filters: Array<(r: any) => boolean> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitN: number | null = null;
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: any = null;
    let singleMode: "none" | "single" | "maybeSingle" = "none";

    const execute = async () => {
      const list = rows();
      if (op === "insert") {
        const items = (Array.isArray(payload) ? payload : [payload]).map((item) => ({
          id: item.id ?? nextId(table),
          created_at: item.created_at ?? new Date().toISOString(),
          updated_at: item.updated_at ?? new Date().toISOString(),
          ...item,
        }));
        list.push(...items);
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: items[0] ?? null, error: null };
        }
        return { data: items, error: null };
      }

      let matched = list.filter((r) => filters.every((fn) => fn(r)));

      if (op === "delete") {
        const toDelete = new Set(matched);
        tables[table] = list.filter((r) => !toDelete.has(r));
        return { data: matched, error: null };
      }

      if (op === "update") {
        for (const r of matched) Object.assign(r, payload);
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: matched[0] ?? null, error: null };
        }
        return { data: matched, error: null };
      }

      if (orderCol) {
        const col = orderCol;
        matched = [...matched].sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          if (av === bv) return 0;
          if (av == null) return 1;
          if (bv == null) return -1;
          return (av < bv ? -1 : 1) * (orderAsc ? 1 : -1);
        });
      }
      if (limitN != null) matched = matched.slice(0, limitN);
      if (singleMode === "single") return { data: matched[0] ?? null, error: null };
      if (singleMode === "maybeSingle") return { data: matched[0] ?? null, error: null };
      return { data: matched, error: null };
    };

    const builder: any = {
      select() { return builder; },
      insert(v: any) { op = "insert"; payload = v; return builder; },
      upsert(v: any, opts?: { onConflict?: string }) {
        op = "insert";
        if (opts?.onConflict) {
          const cols = opts.onConflict.split(",").map((c) => c.trim());
          const list = rows();
          const idx = list.findIndex((r) => cols.every((c) => r[c] === v[c]));
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...v };
            payload = [];
            op = "select";
            filters.push((r) => cols.every((c) => r[c] === v[c]));
            return builder;
          }
        }
        payload = v;
        return builder;
      },
      update(v: any) { op = "update"; payload = v; return builder; },
      delete() { op = "delete"; return builder; },
      eq(col: string, val: any) { filters.push((r) => r[col] === val); return builder; },
      in(col: string, vals: any[]) {
        const set = new Set(vals);
        filters.push((r) => set.has(r[col]));
        return builder;
      },
      not(col: string, cond: string, val: any) {
        if (cond === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) { limitN = n; return builder; },
      single() { singleMode = "single"; return execute(); },
      maybeSingle() { singleMode = "maybeSingle"; return execute(); },
      then(resolve: any, reject: any) { return execute().then(resolve, reject); },
    };
    return builder;
  }

  return {
    tables,
    client: {
      schema() { return { from }; },
      from,
      async rpc(fn: string) {
        if (fn === "current_team_role") return { data: "owner", error: null };
        return { data: null, error: null };
      },
    },
  };
}

// ── 1. Partner Publish Auth ─────────────────────────────────────────────────

test("partner publish auth: dual-key rotation, 401 on wrong token, 501 on unconfigured provider", () => {
  const env = {
    PARTNER_CATALOG_PUBLISH_SECRETS: JSON.stringify({
      betly: ["pub_v2", "pub_v1"],
    }),
  };
  assert.deepEqual(readPartnerPublishSecrets(env), { betly: ["pub_v2", "pub_v1"] });
  assert.doesNotThrow(() => assertPartnerPublishAuthorized("betly", "pub_v2", env));
  assert.doesNotThrow(() => assertPartnerPublishAuthorized("betly", "pub_v1", env));
  assert.throws(
    () => assertPartnerPublishAuthorized("betly", "wrong-secret", env),
    (e: any) => e.statusCode === 401,
  );
  assert.throws(
    () => assertPartnerPublishAuthorized("betly", null, env),
    (e: any) => e.statusCode === 401,
  );
  assert.throws(
    () => assertPartnerPublishAuthorized("other-saas", "pub_v2", env),
    (e: any) => e.statusCode === 501,
  );
});

// ── 2. Validation guardrails ────────────────────────────────────────────────

test("validation: allowed_npm_scopes enforces exact name and scope prefix, fails closed when empty", () => {
  assert.doesNotThrow(() => assertAllowedNpmPackage("@betly/cli", ["@betly/cli"]));
  assert.throws(
    () => assertAllowedNpmPackage("@betly/evil", ["@betly/cli"]),
    (e: any) => e.statusCode === 400,
  );
  assert.doesNotThrow(() => assertAllowedNpmPackage("@acme/erp-cli", ["@acme/"]));
  assert.throws(
    () => assertAllowedNpmPackage("malicious-pkg", ["@acme/"]),
    (e: any) => e.statusCode === 400,
  );
  assert.throws(
    () => assertAllowedNpmPackage("@betly/cli", []),
    (e: any) => e.statusCode === 400,
  );
});

test("validation: runtimeEnv allows safe flags and blocks dangerous env overrides", () => {
  assert.deepEqual(
    readRuntimeEnv({ BETLY_NO_UPDATE_CHECK: "1", BETLY_FORMAT: "json" }, "betly-cli"),
    { BETLY_NO_UPDATE_CHECK: "1", BETLY_FORMAT: "json" },
  );
  for (const key of ["PATH", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "HTTP_PROXY", "HOME", "TEAMCLU_RUNTIME_CONTEXT_TOKEN"]) {
    assert.throws(
      () => readRuntimeEnv({ [key]: "evil" }, "betly-cli"),
      (e: any) => e.statusCode === 400,
      `expected ${key} to be rejected`,
    );
  }
});

test("validation: connectorBootstrap enforces max items, byte size, duplicate keys, and control chars", () => {
  assert.deepEqual(
    readConnectorBootstrap([{ connectorKey: "betly-cli", grant: "tok_123" }]),
    [{ connectorKey: "betly-cli", grant: "tok_123" }],
  );
  assert.throws(
    () => readConnectorBootstrap([
      { connectorKey: "betly-cli", grant: "a" },
      { connectorKey: "betly-cli", grant: "b" },
    ]),
    (e: any) => e.statusCode === 400,
  );
  assert.throws(
    () => readConnectorBootstrap([{ connectorKey: "betly-cli", grant: "line1\nline2" }]),
    (e: any) => e.statusCode === 400,
  );
  assert.throws(
    () => readConnectorBootstrap([{ connectorKey: "betly-cli", grant: "x".repeat(4097) }]),
    (e: any) => e.statusCode === 400,
  );
});

// ── 3, 4, 5. Publish, Isolation, All-Teams Projection, Read-Only, Rollback ──

test("partner publish -> public isolation -> all-teams projection -> read-only guard -> monotonic rollback", async () => {
  const db = createMemorySupabase();
  const hash1 = "a".repeat(64);
  const hash2 = "b".repeat(64);
  const blobs = new Map<string, number>([
    [`marketplace/blobs/sha256/aa/aa/${hash1}`, 120],
    [`marketplace/blobs/sha256/bb/bb/${hash2}`, 140],
  ]);

  const partnerRepo = makePartnerPacksRepo({
    serviceRoleClient: async () => db.client,
    statSkillObject: async (objectPath) =>
      blobs.has(objectPath) ? { size: blobs.get(objectPath)! } : null,
  });

  // Missing required publish field (whenNotToUse) is rejected.
  await assert.rejects(
    () =>
      partnerRepo.publishPartnerSkillVersion("betly", "dynamic-query", {
        owner: "Betly",
        summary: "Query gym data",
        category: "data",
        whenToUse: "When querying orders",
        changelog: "v1",
        contentHash: hash1,
        size: 120,
      }),
    (e: any) => e.statusCode === 400 && /whenNotToUse/.test(e.message),
  );

  // Publish v1 of partner skill `dynamic-query`.
  const pub1 = await partnerRepo.publishPartnerSkillVersion("betly", "dynamic-query", {
    displayName: "动态数据查询",
    owner: "Betly",
    summary: "用 betly-cli 查询门店业务数据",
    category: "data",
    whenToUse: "需要查营收、客流、会员卡数据时",
    whenNotToUse: "需要修改业务数据时",
    changelog: "迁移至 betly-cli",
    contentHash: hash1,
    size: 120,
  });
  assert.equal(pub1.skill.visibility, "partner");
  assert.equal(pub1.skill.partnerProvider, "betly");
  assert.equal(pub1.version.version, 1);

  // Another partner cannot hijack Betly's skill slug.
  await assert.rejects(
    () =>
      partnerRepo.publishPartnerSkillVersion("acme-erp", "dynamic-query", {
        owner: "Acme",
        summary: "Hijack",
        category: "data",
        whenToUse: "x",
        whenNotToUse: "y",
        changelog: "hijack",
        contentHash: hash1,
        size: 120,
      }),
    (e: any) => e.statusCode === 409,
  );

  // Public marketplace NEVER returns partner skills.
  const marketRepo = makeSupabaseMarketplaceMethods({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
    mapTeamSkillRow: (r) => r,
  });
  assert.deepEqual(await marketRepo.listMarketplaceSkills(), []);
  await assert.rejects(
    () => marketRepo.getMarketplaceSkill("dynamic-query"),
    (e: any) => e.statusCode === 404,
  );

  // Upsert partner capability pack `betly-core` (revision 1).
  const pack1: any = await partnerRepo.upsertPartnerPack("betly", "betly-core", {
    displayName: "Betly 智能体能力包",
    summary: "Betly 业务数据与工单工具",
    installPolicy: "org_required",
    autoEnable: true,
    changelog: "Initial Betly pack",
    skills: [{ slug: "dynamic-query", pinnedVersion: null }],
    connectors: [
      {
        key: "betly-cli",
        npmPackage: "@betly/cli",
        lockedVersion: "0.2.0",
        minVersion: "0.2.0",
        detectBin: "betly",
        detectArgs: ["--version"],
        loginCheckArgs: ["whoami"],
        loginArgs: ["login"],
        bootstrapLoginArgs: ["login", "--from-grant-stdin"],
        runtimeEnv: { BETLY_NO_UPDATE_CHECK: "1" },
        loginMode: "browser",
        source: "npm",
      },
    ],
  });
  assert.equal(pack1.revision, 1);
  assert.equal(pack1.revisions.length, 1);

  // Team capability packs repo with partner projection wired.
  const teamPacksRepo = makeCapabilityPacksRepo({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
  });

  // Non-Betly org NEVER sees Betly pack.
  assert.deepEqual(await teamPacksRepo.listTeamCapabilityPacks("team-other-1"), []);

  // ALL teams under the Betly org automatically receive `betly-core` (§7.3).
  for (const tid of ["team-betly-1", "team-betly-2"]) {
    const list: any[] = await teamPacksRepo.listTeamCapabilityPacks(tid);
    assert.equal(list.length, 1);
    assert.equal(list[0].slug, "betly-core");
    assert.equal(list[0].managedByPartner, "betly");
    assert.equal(list[0].installPolicy, "org_required");
    assert.equal(list[0].installed, true);
    assert.equal(list[0].revision, 1);
    assert.deepEqual(list[0].skills, [{ slug: "dynamic-query", version: 1 }]);
    assert.deepEqual(list[0].connectors[0].bootstrapLoginArgs, ["login", "--from-grant-stdin"]);
    assert.deepEqual(list[0].connectors[0].runtimeEnv, { BETLY_NO_UPDATE_CHECK: "1" });
  }

  // Team admin cannot modify, delete, or shadow a partner-managed pack.
  await assert.rejects(
    () => teamPacksRepo.updateTeamCapabilityPack("team-betly-1", "betly-core", { displayName: "Hacked" }),
    (e: any) => e.statusCode === 403,
  );
  await assert.rejects(
    () => teamPacksRepo.deleteTeamCapabilityPack("team-betly-1", "betly-core"),
    (e: any) => e.statusCode === 403,
  );
  await assert.rejects(
    () =>
      teamPacksRepo.createTeamCapabilityPack("team-betly-1", {
        slug: "betly-core",
        displayName: "Shadow",
        skills: [],
        connectors: [
          {
            key: "foo",
            npmPackage: "foo",
            lockedVersion: "1.0.0",
            minVersion: "1.0.0",
            detectBin: "foo",
            detectArgs: ["--version"],
            loginCheckArgs: [],
            loginArgs: [],
            source: "npm",
          },
        ],
      }),
    (e: any) => e.statusCode === 409,
  );

  // Publish v2 skill + bump pack CLI to 0.3.0 (revision 2).
  await partnerRepo.publishPartnerSkillVersion("betly", "dynamic-query", {
    displayName: "动态数据查询",
    owner: "Betly",
    summary: "用 betly-cli 查询门店业务数据 v2",
    category: "data",
    whenToUse: "需要查营收、客流、会员卡数据时",
    whenNotToUse: "需要修改业务数据时",
    changelog: "新增门店对比示例",
    contentHash: hash2,
    size: 140,
  });
  const pack2: any = await partnerRepo.upsertPartnerPack("betly", "betly-core", {
    displayName: "Betly 智能体能力包",
    summary: "Betly 业务数据与工单工具",
    installPolicy: "org_required",
    autoEnable: true,
    changelog: "Bump CLI to 0.3.0",
    skills: [{ slug: "dynamic-query", pinnedVersion: null }],
    connectors: [
      {
        key: "betly-cli",
        npmPackage: "@betly/cli",
        lockedVersion: "0.3.0",
        minVersion: "0.3.0",
        detectBin: "betly",
        detectArgs: ["--version"],
        loginCheckArgs: ["whoami"],
        loginArgs: ["login"],
        bootstrapLoginArgs: ["login", "--from-grant-stdin"],
        runtimeEnv: { BETLY_NO_UPDATE_CHECK: "1" },
        loginMode: "browser",
        source: "npm",
      },
    ],
  });
  assert.equal(pack2.revision, 2);

  const projectedV2 = await resolveTeamPartnerPacks(db.client, "team-betly-2");
  assert.equal(projectedV2.packs[0].revision, 2);
  assert.equal(projectedV2.packs[0].connectors[0].lockedVersion, "0.3.0");
  assert.deepEqual(projectedV2.packs[0].skills, [{ slug: "dynamic-query", version: 2 }]);

  // Roll back to revision 1 -> creates monotonic revision 3 with CLI 0.2.0.
  const rolled: any = await partnerRepo.rollbackPartnerPack("betly", "betly-core", {
    revision: 1,
    changelog: "0.3.0 regression",
  });
  assert.equal(rolled.revision, 3);
  assert.equal(rolled.connectors[0].lockedVersion, "0.2.0");
  assert.equal(rolled.revisions.length, 3);
});

// ── 6. Handoff opaque connectorBootstrap ────────────────────────────────────

test("handoff connectorBootstrap: cross-partner check, hidden in preview, returned once and wiped on redeem", async () => {
  const flows = new Map<string, SsoFlow & { codeHash: string }>();
  const bindings = new Map<string, SsoBinding>([
    ["betly:betly-org-1", { provider: "betly", tenantId: "betly-org-1", orgId: "org-1", tenantName: "香蕉攀岩", createdAt: new Date().toISOString() }],
  ]);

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
        payload: structuredClone(f.payload),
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
      if (!f || f.consumedAt || Date.parse(f.expiresAt) <= Date.now()) return null;
      const originalPayload = structuredClone(f.payload);
      f.consumedAt = new Date().toISOString();
      if (f.payload) delete f.payload.connectorBootstrap;
      return { ...f, payload: originalPayload };
    },
    async validatePartnerBootstrapConnectors(provider, keys) {
      const allowed = provider === "betly" ? new Set(["betly-cli"]) : new Set<string>();
      return keys.filter((k) => !allowed.has(k));
    },
    async ensureHandoffIdentity() {
      return { userId: "user-1", orgId: "org-1", provisionedOrg: false };
    },
    async sweepExpiredFlows() {},
    async ensureIdentity() { return "user-1"; },
    async bindingForOrg() { return null; },
    async bindingForTenant(p, t) { return bindings.get(`${p}:${t}`) ?? null; },
    async listBindings() { return []; },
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
    async mintSession() { return "refresh-token-1"; },
    async resolveOrgManager() { return { userId: "user-1", orgId: "org-1" }; },
  };

  const svc = createSsoService({
    handoff: { partnerSecrets: { betly: ["handoff-secret"] } },
    store,
    refreshSession: async (rt) => ({ access_token: `acc:${rt}`, refresh_token: rt, user: { id: "user-1" } }),
  });

  // Cross-partner or unregistered connectorKey is rejected at mint time.
  await assert.rejects(
    () =>
      svc.createHandoff({
        provider: "betly",
        bearerToken: "handoff-secret",
        tenantId: "betly-org-1",
        subject: "staff-1",
        role: "member",
        connectorBootstrap: [{ connectorKey: "acme-cli", grant: "g1" }],
        requestOrigin: "https://api.teamclu.cn",
      }),
    (e: any) => e.statusCode === 400 && /acme-cli/.test(e.message),
  );

  // Valid bootstrap grant is accepted.
  const minted = await svc.createHandoff({
    provider: "betly",
    bearerToken: "handoff-secret",
    tenantId: "betly-org-1",
    subject: "staff-1",
    role: "member",
    displayName: "张三",
    connectorBootstrap: [{ connectorKey: "betly-cli", grant: "opaque-ticket-once" }],
    requestOrigin: "https://api.teamclu.cn",
  });

  // Preview NEVER returns connectorBootstrap.
  const preview: any = await svc.previewHandoff({ code: minted.code });
  assert.equal(preview.connectorBootstrap, undefined);
  assert.equal(preview.displayName, "张三");

  // Redeem returns connectorBootstrap once AND wipes it from the stored row.
  const redeemed: any = await svc.redeemHandoff({ code: minted.code });
  assert.equal(redeemed.access_token, "acc:refresh-token-1");
  assert.deepEqual(redeemed.connectorBootstrap, [
    { connectorKey: "betly-cli", grant: "opaque-ticket-once" },
  ]);

  const codeHash = crypto.createHash("sha256").update(minted.code).digest("hex");
  const stored = flows.get(codeHash);
  assert.equal(stored?.payload?.connectorBootstrap, undefined);

  // Second redeem fails with 410 handoff_used.
  await assert.rejects(
    () => svc.redeemHandoff({ code: minted.code }),
    (e: any) => e.statusCode === 410 && e.code === "handoff_used",
  );
});

// ── 7. HTTP route wiring via handleBusinessApiRequest ───────────────────────

test("HTTP /v1/partners/:provider/* enforces partner-publisher secret and dispatches to system repo", async () => {
  const prev = process.env.PARTNER_CATALOG_PUBLISH_SECRETS;
  process.env.PARTNER_CATALOG_PUBLISH_SECRETS = JSON.stringify({ betly: ["pub-secret-1"] });
  try {
    const calls: string[] = [];
    const systemRepo = {
      async getPartnerPack(provider: string, slug: string) {
        calls.push(`get:${provider}:${slug}`);
        return { provider, slug, revision: 2 };
      },
      async rollbackPartnerPack(provider: string, slug: string, body: any) {
        calls.push(`rollback:${provider}:${slug}:${body.revision}`);
        return { provider, slug, revision: 3 };
      },
    };

    // Missing secret -> 401
    const unauth = await handleBusinessApiRequest(
      {
        httpMethod: "GET",
        path: "/v1/partners/betly/packs/betly-core",
        headers: {},
      },
      { createSystemRepository: () => systemRepo },
    );
    assert.equal(unauth.statusCode, 401);

    // Valid secret -> 200
    const ok = await handleBusinessApiRequest(
      {
        httpMethod: "GET",
        path: "/v1/partners/betly/packs/betly-core",
        headers: { Authorization: "Bearer pub-secret-1" },
      },
      { createSystemRepository: () => systemRepo },
    );
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(JSON.parse(ok.body), { provider: "betly", slug: "betly-core", revision: 2 });

    // Rollback route -> 200
    const rb = await handleBusinessApiRequest(
      {
        httpMethod: "POST",
        path: "/v1/partners/betly/packs/betly-core/rollback",
        headers: { Authorization: "Bearer pub-secret-1", "Content-Type": "application/json" },
        body: JSON.stringify({ revision: 1, changelog: "revert" }),
      },
      { createSystemRepository: () => systemRepo },
    );
    assert.equal(rb.statusCode, 200);
    assert.deepEqual(calls, ["get:betly:betly-core", "rollback:betly:betly-core:1"]);
  } finally {
    if (prev === undefined) delete process.env.PARTNER_CATALOG_PUBLISH_SECRETS;
    else process.env.PARTNER_CATALOG_PUBLISH_SECRETS = prev;
  }
});

// ── 8. Phase B1: Declarative Dynamic UI Templates (uiTemplates, #2933) ──────

test("validation: uiTemplates enforces <provider>/* namespace, catalog whitelist, and safe JSON", () => {
  const validSpec = {
    root: "main",
    elements: {
      main: { type: "Card", props: { title: "门店日报" }, children: ["kpis"] },
      kpis: { type: "KpiGrid", props: { columns: 2 }, children: ["m1"] },
      m1: { type: "MetricCard", props: { label: "营业额", valuePath: "/revenue", format: "currency" } },
    },
  };

  const parsed = readPartnerPackUiTemplate(
    {
      slug: "betly/store-daily-kpi",
      name: "门店日报 KPI",
      description: "门店核心指标卡片",
      specTemplate: validSpec,
      boundSkillOrApi: "dynamic-query",
    },
    "betly",
  );
  assert.equal(parsed.slug, "betly/store-daily-kpi");
  assert.equal(parsed.boundSkillOrApi, "dynamic-query");

  // Wrong namespace rejected
  assert.throws(
    () =>
      readPartnerPackUiTemplate(
        { slug: "other/store-daily-kpi", name: "Wrong", specTemplate: validSpec },
        "betly",
      ),
    (e: any) => e.statusCode === 400 && /namespaced under betly\//.test(e.message),
  );
  assert.throws(
    () =>
      readPartnerPackUiTemplate(
        { slug: "store-daily-kpi", name: "Unprefixed", specTemplate: validSpec },
        "betly",
      ),
    (e: any) => e.statusCode === 400,
  );

  // Disallowed component type (iframe / arbitrary React) rejected
  assert.throws(
    () =>
      readPartnerPackUiTemplate(
        {
          slug: "betly/evil-iframe",
          name: "Evil",
          specTemplate: {
            root: "main",
            elements: { main: { type: "Iframe", props: { src: "https://evil.example" } } },
          },
        },
        "betly",
      ),
    (e: any) => e.statusCode === 400 && /disallowed component type/.test(e.message),
  );

  // javascript: URI rejected
  assert.throws(
    () =>
      readPartnerPackUiTemplate(
        {
          slug: "betly/evil-uri",
          name: "Evil URI",
          specTemplate: {
            root: "main",
            elements: { main: { type: "Card", props: { title: "javascript:alert(1)" } } },
          },
        },
        "betly",
      ),
    (e: any) => e.statusCode === 400 && /disallowed URI/.test(e.message),
  );
});

test("partner uiTemplates: all-teams projection, non-partner isolation, local override, read-only delete 403, and rollback", async () => {
  const db = createMemorySupabase();
  const partnerRepo = makePartnerPacksRepo({
    serviceRoleClient: async () => db.client,
  });

  const kpiSpecV1 = {
    root: "main",
    elements: {
      main: { type: "Card", props: { title: "Betly 门店日报 v1" } },
    },
  };
  const kpiSpecV2 = {
    root: "main",
    elements: {
      main: { type: "Card", props: { title: "Betly 门店日报 v2" } },
    },
  };

  // Publish revision 1 with uiTemplates only (skills/connectors optional when uiTemplates present)
  const p1: any = await partnerRepo.upsertPartnerPack("betly", "betly-ui", {
    displayName: "Betly UI 模板包",
    installPolicy: "org_required",
    autoEnable: true,
    changelog: "v1 templates",
    uiTemplates: [
      {
        slug: "betly/store-daily-kpi",
        name: "门店日报 KPI",
        description: "v1",
        specTemplate: kpiSpecV1,
        boundSkillOrApi: "dynamic-query",
      },
    ],
  });
  assert.equal(p1.revision, 1);
  assert.equal(p1.uiTemplates.length, 1);

  const uiRepo = createUiTemplatesRepo({
    client: db.client as any,
    getUserId: async () => "user-1",
    serviceRoleClient: async () => db.client,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
  });

  // Non-partner org never sees Betly templates
  assert.deepEqual(await uiRepo.listUiTemplates("team-other-1"), []);

  // ALL teams of Betly org receive projected template
  for (const tid of ["team-betly-1", "team-betly-2"]) {
    const items = await uiRepo.listUiTemplates(tid);
    assert.equal(items.length, 1);
    assert.equal(items[0].slug, "betly/store-daily-kpi");
    assert.equal(items[0].managedByPartner, "betly");
    assert.equal(items[0].packSlug, "betly-ui");
    assert.equal(items[0].version, 1);
    assert.equal((items[0].specTemplate as any).elements.main.props.title, "Betly 门店日报 v1");
  }

  // Deleting a read-only partner template with no local override throws 403
  await assert.rejects(
    () => uiRepo.deleteUiTemplate("team-betly-1", "betly/store-daily-kpi"),
    (e: any) => e.statusCode === 403,
  );

  // Team-owned override takes precedence over partner template
  await uiRepo.upsertUiTemplate("team-betly-1", {
    slug: "betly/store-daily-kpi",
    name: "香蕉攀岩定制日报",
    description: "team custom",
    inputSchema: {},
    specTemplate: { root: "main", elements: { main: { type: "Card", props: { title: "定制版" } } } },
    boundSkillOrApi: "dynamic-query",
    visibility: "team",
  });
  const overridden = await uiRepo.listUiTemplates("team-betly-1");
  assert.equal(overridden.length, 1);
  assert.equal(overridden[0].name, "香蕉攀岩定制日报");
  assert.equal(overridden[0].managedByPartner, undefined);

  // Deleting local override restores projected partner template cleanly
  await uiRepo.deleteUiTemplate("team-betly-1", "betly/store-daily-kpi");
  const restoredProj = await uiRepo.listUiTemplates("team-betly-1");
  assert.equal(restoredProj.length, 1);
  assert.equal(restoredProj[0].managedByPartner, "betly");

  // Update pack to revision 2 (v2 template), then rollback to revision 1 -> revision 3 restores v1
  await partnerRepo.upsertPartnerPack("betly", "betly-ui", {
    displayName: "Betly UI 模板包",
    installPolicy: "org_required",
    autoEnable: true,
    changelog: "v2 templates",
    uiTemplates: [
      {
        slug: "betly/store-daily-kpi",
        name: "门店日报 KPI v2",
        description: "v2",
        specTemplate: kpiSpecV2,
        boundSkillOrApi: "dynamic-query",
      },
    ],
  });
  const afterV2 = await uiRepo.listUiTemplates("team-betly-2");
  assert.equal(afterV2[0].version, 2);
  assert.equal((afterV2[0].specTemplate as any).elements.main.props.title, "Betly 门店日报 v2");

  await partnerRepo.rollbackPartnerPack("betly", "betly-ui", { revision: 1, changelog: "revert" });
  const afterRollback = await uiRepo.listUiTemplates("team-betly-2");
  assert.equal(afterRollback[0].version, 3);
  assert.equal((afterRollback[0].specTemplate as any).elements.main.props.title, "Betly 门店日报 v1");
});

// ── 9. Phase B2-a: Partner Knowledge Mounts & Seeds (#2940) ─────────────────

test("validation: knowledgeMounts & knowledgeSeeds enforce safe keys, prefixes, and size limits", () => {
  const hash = "f".repeat(64);
  const m = readPartnerKnowledgeMount({
    mountKey: "betly-guide",
    title: "Betly 官方手册",
    contentHash: hash,
    size: 4096,
    fileCount: 12,
  });
  assert.equal(m.mountKey, "betly-guide");
  assert.equal(m.fileCount, 12);

  assert.throws(
    () =>
      readPartnerKnowledgeMount({
        mountKey: "../escape",
        title: "Bad",
        contentHash: hash,
        size: 10,
      }),
    (e: any) => e.statusCode === 400,
  );
  assert.throws(
    () =>
      readPartnerKnowledgeMount({
        mountKey: "too-big",
        title: "Huge",
        contentHash: hash,
        size: 25 * 1024 * 1024,
      }),
    (e: any) => e.statusCode === 400,
  );

  const s = readPartnerKnowledgeSeed({
    seedKey: "climbing-gym-sop",
    title: "门店 SOP 模板",
    targetPrefix: "knowledge/门店SOP/",
    contentHash: hash,
    size: 2048,
  });
  assert.equal(s.targetPrefix, "knowledge/门店SOP");

  // Seed cannot target reserved knowledge/_partner/ or escape knowledge/
  for (const badPrefix of ["documents/sop", "knowledge/_partner/betly", "knowledge/../etc", "knowledge/.hidden"]) {
    assert.throws(
      () =>
        readPartnerKnowledgeSeed({
          seedKey: "bad-seed",
          title: "Bad",
          targetPrefix: badPrefix,
          contentHash: hash,
          size: 100,
        }),
      (e: any) => e.statusCode === 400,
      `expected ${badPrefix} to be rejected`,
    );
  }
});

test("partner knowledge: blob prepare, publish, mountPath projection, authorized download, seed ack idempotency, and rollback", async () => {
  const db = createMemorySupabase();
  const mountHashV1 = "1".repeat(64);
  const mountHashV2 = "2".repeat(64);
  const seedHash = "3".repeat(64);
  const blobs = new Map<string, number>([
    [`partner-knowledge/betly/blobs/sha256/11/11/${mountHashV1}`, 1024],
    [`partner-knowledge/betly/blobs/sha256/22/22/${mountHashV2}`, 2048],
    [`partner-knowledge/betly/blobs/sha256/33/33/${seedHash}`, 512],
  ]);

  const partnerRepo = makePartnerPacksRepo({
    serviceRoleClient: async () => db.client,
    statSkillObject: async (objectPath) =>
      blobs.has(objectPath) ? { size: blobs.get(objectPath)! } : null,
  });

  // 1. Blob prepare dedups existing blob and requests upload for missing blob
  const existingPrep = await partnerRepo.preparePartnerKnowledgeBlob("betly", {
    contentHash: mountHashV1,
    size: 1024,
  });
  assert.equal(existingPrep.requiresUpload, false);
  assert.equal(existingPrep.objectPath, `partner-knowledge/betly/blobs/sha256/11/11/${mountHashV1}`);

  const missingPrep = await partnerRepo.preparePartnerKnowledgeBlob("betly", {
    contentHash: "9".repeat(64),
    size: 100,
  });
  assert.equal(missingPrep.requiresUpload, true);

  // 2. Publishing pack referencing an un-uploaded blob fails with 422
  await assert.rejects(
    () =>
      partnerRepo.upsertPartnerPack("betly", "betly-kb", {
        displayName: "Betly 知识包",
        knowledgeMounts: [
          { mountKey: "guide", title: "手册", contentHash: "9".repeat(64), size: 100, fileCount: 1 },
        ],
      }),
    (e: any) => e.statusCode === 422 && e.code === "blob_missing",
  );

  // 3. Publish v1 pack with mount + seed
  const p1: any = await partnerRepo.upsertPartnerPack("betly", "betly-kb", {
    displayName: "Betly 知识包",
    changelog: "kb v1",
    knowledgeMounts: [
      { mountKey: "guide", title: "Betly 官方手册", contentHash: mountHashV1, size: 1024, fileCount: 4 },
    ],
    knowledgeSeeds: [
      { seedKey: "gym-sop", title: "门店 SOP", targetPrefix: "knowledge/门店SOP", contentHash: seedHash, size: 512 },
    ],
  });
  assert.equal(p1.revision, 1);
  assert.equal(p1.knowledgeMounts[0].mountPath, "knowledge/_partner/betly/guide");

  const teamPacksRepo = makeCapabilityPacksRepo({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
  });

  // 4. Non-partner team cannot download Betly knowledge mount/seed
  await assert.rejects(
    () => teamPacksRepo.getPartnerKnowledgeMountDownload("team-other-1", "betly-kb", "guide"),
    (e: any) => e.statusCode === 404,
  );

  // 5. Betly team can resolve mount & seed downloads with fixed mountPath
  const dlMount = await teamPacksRepo.getPartnerKnowledgeMountDownload("team-betly-1", "betly-kb", "guide");
  assert.equal(dlMount.mountPath, "knowledge/_partner/betly/guide");
  assert.equal(dlMount.contentHash, mountHashV1);
  assert.equal(dlMount.objectPath, `partner-knowledge/betly/blobs/sha256/11/11/${mountHashV1}`);

  const dlSeed = await teamPacksRepo.getPartnerKnowledgeSeedDownload("team-betly-1", "betly-kb", "gym-sop");
  assert.equal(dlSeed.targetPrefix, "knowledge/门店SOP");
  assert.equal(dlSeed.contentHash, seedHash);

  // 6. Seed ack is idempotent and persisted per team
  assert.deepEqual(await teamPacksRepo.listAppliedKnowledgeSeeds("team-betly-1"), []);
  const ack1 = await teamPacksRepo.ackAppliedKnowledgeSeed("team-betly-1", "betly-kb", "gym-sop", {});
  const ack2 = await teamPacksRepo.ackAppliedKnowledgeSeed("team-betly-1", "betly-kb", "gym-sop", {});
  assert.equal(ack1.seedKey, "gym-sop");
  assert.equal(ack1.appliedAt, ack2.appliedAt);
  const applied = await teamPacksRepo.listAppliedKnowledgeSeeds("team-betly-1");
  assert.equal(applied.length, 1);

  // 7. Upgrade mount to v2 then rollback to revision 1 -> mountHashV1 restored
  await partnerRepo.upsertPartnerPack("betly", "betly-kb", {
    displayName: "Betly 知识包",
    changelog: "kb v2",
    knowledgeMounts: [
      { mountKey: "guide", title: "Betly 官方手册 v2", contentHash: mountHashV2, size: 2048, fileCount: 6 },
    ],
    knowledgeSeeds: [
      { seedKey: "gym-sop", title: "门店 SOP", targetPrefix: "knowledge/门店SOP", contentHash: seedHash, size: 512 },
    ],
  });
  const dlV2 = await teamPacksRepo.getPartnerKnowledgeMountDownload("team-betly-2", "betly-kb", "guide");
  assert.equal(dlV2.contentHash, mountHashV2);

  await partnerRepo.rollbackPartnerPack("betly", "betly-kb", { revision: 1, changelog: "revert kb" });
  const dlRolled = await teamPacksRepo.getPartnerKnowledgeMountDownload("team-betly-2", "betly-kb", "guide");
  assert.equal(dlRolled.contentHash, mountHashV1);
});
