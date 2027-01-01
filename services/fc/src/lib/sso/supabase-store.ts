// SsoStore over Supabase. Everything but resolveOrgManager runs as
// service_role: the sso_* tables and RPCs grant nothing to clients
// (20261126120000_enterprise_sso.sql). resolveOrgManager runs as the caller so
// RLS decides whether they can see the team at all.
import { randomUUID } from "node:crypto";
import { createWecomAppFlowStore } from "./wecom-app-flow-store.js";
import { ApiError } from "../http-utils.js";
import { REALTIME_TRANSPORT_OPTS } from "../supabase-repo/shared.js";
import {
  SsoTenantNotBoundError,
  type HandoffPayload,
  type SsoBinding,
  type SsoDirectoryApp,
  type SsoFlow,
  type SsoStore,
} from "./sso-service.js";

export interface SupabaseSsoStoreOptions {
  supabaseUrl: string;
  publishableKey: string;
  serviceRoleKey: string;
  createClient: (url: string, key: string, opts?: any) => any;
  nowMs?: () => number;
}

function flowFromRow(r: any): SsoFlow {
  return {
    state: r.state,
    provider: r.provider,
    kind: r.kind,
    redirect: r.redirect ?? null,
    codeChallenge: r.code_challenge ?? null,
    orgId: r.org_id ?? null,
    requestedBy: r.requested_by ?? null,
    userId: r.user_id ?? null,
    payload: (r.payload as HandoffPayload | null) ?? null,
    expiresAt: r.expires_at,
    consumedAt: r.consumed_at ?? null,
    linkedAt: r.linked_at ?? null,
  };
}

function bindingFromRow(r: any): SsoBinding {
  return {
    provider: r.provider,
    tenantId: r.tenant_id,
    orgId: r.org_id,
    tenantName: r.tenant_name ?? null,
    createdAt: r.created_at,
  };
}

function directoryAppFromRow(r: any): SsoDirectoryApp {
  return {
    provider: r.provider,
    tenantId: r.tenant_id,
    authCorpId: r.auth_corp_id ?? null,
    permanentCode: r.permanent_code,
    namesGranted: !!r.names_granted,
    lastCheckedAt: r.last_checked_at ?? null,
    lastError: r.last_error ?? null,
    createdAt: r.created_at,
  };
}

function fail(what: string, error: any): never {
  throw new ApiError(500, "internal", `sso ${what} failed: ${error?.message ?? error}`);
}

export function createSupabaseSsoStore(options: SupabaseSsoStoreOptions): SsoStore {
  const { supabaseUrl, publishableKey, serviceRoleKey, createClient } = options;
  const nowIso = () => new Date((options.nowMs ?? Date.now)()).toISOString();
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "amux" },
    realtime: REALTIME_TRANSPORT_OPTS,
  });
  const FLOW_COLS = "state, provider, kind, redirect, code_challenge, org_id, requested_by, user_id, payload, expires_at, consumed_at, linked_at";
  const BINDING_COLS = "provider, tenant_id, org_id, tenant_name, created_at";

  async function consumeFlow(state: string, kind: "install" | "directory") {
    const { data, error } = await admin
      .from("sso_flows")
      .update({ consumed_at: nowIso() })
      .eq("state", state)
      .eq("kind", kind)
      .is("consumed_at", null)
      .select(FLOW_COLS);
    if (error) fail(`consume ${kind} flow`, error);
    return data?.[0] ? flowFromRow(data[0]) : null;
  }

  const DIRECTORY_COLS = "provider, tenant_id, auth_corp_id, permanent_code, names_granted, last_checked_at, last_error, created_at";

  return {
    wecomAppFlows: createWecomAppFlowStore(admin),

    async saveSuiteTicket(provider, suiteId, ticket) {
      const { error } = await admin
        .from("sso_suite_tickets")
        .upsert({ provider, suite_id: suiteId, ticket, updated_at: nowIso() }, { onConflict: "provider,suite_id" });
      if (error) fail("save suite ticket", error);
    },

    async loadSuiteTicket(provider, suiteId) {
      const { data, error } = await admin
        .from("sso_suite_tickets")
        .select("ticket")
        .eq("provider", provider)
        .eq("suite_id", suiteId)
        .maybeSingle();
      if (error) fail("load suite ticket", error);
      return data?.ticket ?? null;
    },

    async createFlow(flow) {
      const { error } = await admin.from("sso_flows").insert({
        state: flow.state,
        provider: flow.provider,
        kind: flow.kind,
        redirect: flow.redirect,
        code_challenge: flow.codeChallenge,
        org_id: flow.orgId,
        requested_by: flow.requestedBy,
        expires_at: flow.expiresAt,
      });
      if (error) fail("create flow", error);
    },

    async getFlow(state) {
      const { data, error } = await admin.from("sso_flows").select(FLOW_COLS).eq("state", state).maybeSingle();
      if (error) fail("read flow", error);
      return data ? flowFromRow(data) : null;
    },

    async completeLoginFlow(state, { userId, codeHash, expiresAt, linkedAt }) {
      const { data, error } = await admin
        .from("sso_flows")
        .update({ user_id: userId, exchange_code_hash: codeHash, expires_at: expiresAt, ...(linkedAt ? { linked_at: linkedAt } : {}) })
        .eq("state", state)
        .eq("kind", "login")
        .is("user_id", null)
        .is("consumed_at", null)
        .gt("expires_at", nowIso())
        .select("state");
      if (error) fail("complete login flow", error);
      return (data ?? []).length === 1;
    },

    async consumeLoginCode(codeHash) {
      const { data, error } = await admin
        .from("sso_flows")
        .update({ consumed_at: nowIso() })
        .eq("exchange_code_hash", codeHash)
        .eq("kind", "login")
        .is("consumed_at", null)
        .select(FLOW_COLS);
      if (error) fail("consume login code", error);
      return data?.[0] ? flowFromRow(data[0]) : null;
    },

    async consumeInstallFlow(state) {
      return consumeFlow(state, "install");
    },

    async consumeDirectoryFlow(state) {
      return consumeFlow(state, "directory");
    },

    async createHandoffFlow(flow) {
      const { error } = await admin.from("sso_flows").insert({
        state: flow.state,
        provider: flow.provider,
        kind: "handoff",
        org_id: flow.orgId,
        exchange_code_hash: flow.codeHash,
        payload: flow.payload,
        expires_at: flow.expiresAt,
      });
      if (error) fail("create handoff flow", error);
    },

    async getHandoffByCodeHash(codeHash) {
      const { data, error } = await admin
        .from("sso_flows")
        .select(FLOW_COLS)
        .eq("exchange_code_hash", codeHash)
        .eq("kind", "handoff")
        .maybeSingle();
      if (error) fail("read handoff flow", error);
      return data ? flowFromRow(data) : null;
    },

    async consumeHandoffCode(codeHash) {
      // Atomic consume + wipe of `payload.connectorBootstrap` via SQL RPC so
      // opaque CLI bootstrap grants are never left behind in sso_flows.
      const { data, error } = await admin.rpc("consume_handoff_flow", {
        p_code_hash: codeHash,
      });
      if (error) fail("consume handoff code", error);
      const row = Array.isArray(data) ? data[0] : data;
      return row ? flowFromRow(row) : null;
    },

    async validatePartnerBootstrapConnectors(provider, connectorKeys) {
      if (!connectorKeys.length) return [];
      const normalized = provider.trim().toLowerCase();
      const { data: packs, error: pErr } = await admin
        .from("partner_capability_packs")
        .select("id")
        .eq("provider", normalized);
      if (pErr) fail("lookup partner packs for bootstrap", pErr);
      const packIds = (packs ?? []).map((p: any) => p.id);
      if (!packIds.length) return [...connectorKeys];

      const { data: connectors, error: cErr } = await admin
        .from("partner_capability_pack_connectors")
        .select("connector_key, bootstrap_login_args")
        .in("pack_id", packIds)
        .in("connector_key", [...connectorKeys]);
      if (cErr) fail("lookup partner connectors for bootstrap", cErr);

      const allowed = new Set<string>(
        (connectors ?? [])
          .filter(
            (c: any) =>
              Array.isArray(c.bootstrap_login_args) && c.bootstrap_login_args.length > 0,
          )
          .map((c: any) => String(c.connector_key)),
      );
      return connectorKeys.filter((key) => !allowed.has(key));
    },

    async ensureHandoffIdentity({ provider, tenantId, tenantName, subject, role, nickname, mobile, email }) {
      const { data: prepData, error: prepErr } = await admin.rpc("prepare_handoff_org", {
        p_provider: provider,
        p_tenant_id: tenantId,
        p_tenant_name: tenantName ?? null,
        p_subject: subject,
        p_role: role,
        p_mobile: mobile ?? null,
      });
      if (prepErr) {
        if (prepErr.code === "P0002") throw new SsoTenantNotBoundError(prepErr.message);
        if (prepErr.code === "22023") throw new ApiError(400, "validation_failed", prepErr.message);
        fail("prepare handoff org", prepErr);
      }
      const prep = Array.isArray(prepData) ? prepData[0] : prepData;
      if (!prep?.org_id) fail("prepare handoff org", "missing org_id");
      const orgId = String(prep.org_id);
      if (prep.existing_user_id) {
        return {
          userId: String(prep.existing_user_id),
          orgId,
          provisionedOrg: false,
        };
      }

      const provisionedOrg = prep.provisioned_org === true;
      const normalizedProvider = provider.trim().toLowerCase();
      const syntheticEmail = `${randomUUID()}@teamclu.${normalizedProvider}`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email: syntheticEmail,
        email_confirm: true,
        app_metadata: { org_id: orgId, sso_provider: normalizedProvider },
      });
      if (createErr || !created?.user?.id) {
        fail("create handoff auth user", createErr ?? "no user returned");
      }
      const createdUserId = String(created.user.id);

      const cleanupOrphanAuthUser = async () => {
        try {
          await admin.auth.admin.deleteUser(createdUserId);
        } catch {
          // Best-effort cleanup of an unused GoTrue account.
        }
      };

      const { data: attachData, error: attachErr } = await admin.rpc("attach_handoff_identity", {
        p_provider: provider,
        p_tenant_id: tenantId,
        p_subject: subject,
        p_org_id: orgId,
        p_user_id: createdUserId,
        p_role: role,
        p_provisioned_org: provisionedOrg,
        p_nickname: nickname ?? null,
        p_mobile: mobile ?? null,
        p_email: email ?? null,
      });
      if (attachErr) {
        await cleanupOrphanAuthUser();
        if (attachErr.code === "P0002") throw new SsoTenantNotBoundError(attachErr.message);
        if (attachErr.code === "22023") throw new ApiError(400, "validation_failed", attachErr.message);
        fail("attach handoff identity", attachErr);
      }
      const attached = Array.isArray(attachData) ? attachData[0] : attachData;
      if (!attached?.user_id) {
        await cleanupOrphanAuthUser();
        fail("attach handoff identity", "missing user_id");
      }
      if (attached.attached === false) {
        await cleanupOrphanAuthUser();
        return {
          userId: String(attached.user_id),
          orgId,
          provisionedOrg: false,
        };
      }
      return {
        userId: String(attached.user_id),
        orgId,
        provisionedOrg,
      };
    },

    async sweepExpiredFlows() {
      // An hour of slack keeps a just-expired row readable for a clear error.
      const cutoff = new Date(Date.parse(nowIso()) - 60 * 60 * 1000).toISOString();
      const { error } = await admin.from("sso_flows").delete().lt("expires_at", cutoff);
      if (error) fail("sweep flows", error);
    },

    async ensureIdentity({ provider, tenantId, subject, nickname, expectedOrgId }) {
      const { data, error } = await admin.rpc(expectedOrgId === undefined ? "ensure_sso_identity" : "ensure_sso_identity_for_org", {
        p_provider: provider,
        p_tenant_id: tenantId,
        p_subject: subject,
        p_nickname: nickname ?? null,
        ...(expectedOrgId === undefined ? {} : { p_org_id: expectedOrgId }),
      });
      if (error) {
        if (error.code === "P0002") throw new SsoTenantNotBoundError(error.message);
        fail("ensure identity", error);
      }
      if (typeof data !== "string" || !data) fail("ensure identity", "no user id");
      return data;
    },

    async mintSession(userId, linkedAt) {
      const { data, error } = await admin.rpc(linkedAt ? "sso_mint_session_for_binding" : "sso_mint_session", {
        p_user_id: userId, ...(linkedAt ? { p_linked_at: linkedAt } : {}),
      });
      if (error) {
        if (error.code === "42501") throw new ApiError(403, "forbidden", error.message);
        fail("mint session", error);
      }
      if (typeof data !== "string" || !data) fail("mint session", "no refresh token");
      return data;
    },

    async bindingForOrg(provider, orgId) {
      const { data, error } = await admin
        .from("sso_org_bindings")
        .select(BINDING_COLS)
        .eq("provider", provider)
        .eq("org_id", orgId)
        .limit(1);
      if (error) fail("read binding", error);
      return data?.[0] ? bindingFromRow(data[0]) : null;
    },

    async listBindings(provider) {
      const { data, error } = await admin.from("sso_org_bindings").select(BINDING_COLS).eq("provider", provider);
      if (error) fail("list bindings", error);
      return (data ?? []).map(bindingFromRow);
    },

    async bindingForTenant(provider, tenantId) {
      const { data, error } = await admin
        .from("sso_org_bindings")
        .select(BINDING_COLS)
        .eq("provider", provider)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (error) fail("read binding", error);
      return data ? bindingFromRow(data) : null;
    },

    async saveBinding({ provider, tenantId, orgId, tenantName, permanentCode, boundBy }) {
      const { error } = await admin.from("sso_org_bindings").upsert(
        {
          provider,
          tenant_id: tenantId,
          org_id: orgId,
          tenant_name: tenantName,
          permanent_code: permanentCode,
          bound_by: boundBy,
          updated_at: nowIso(),
        },
        { onConflict: "provider,tenant_id" },
      );
      if (error) fail("save binding", error);
    },

    async deleteBinding(provider, tenantId) {
      const { error } = await admin.from("sso_org_bindings").delete().eq("provider", provider).eq("tenant_id", tenantId);
      if (error) fail("delete binding", error);
    },

    async getDirectoryApp(provider, tenantId) {
      const { data, error } = await admin
        .from("sso_directory_apps")
        .select(DIRECTORY_COLS)
        .eq("provider", provider)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (error) fail("read directory app", error);
      return data ? directoryAppFromRow(data) : null;
    },

    async directoryAppForAuthCorp(provider, authCorpId) {
      // Interpolated into a PostgREST filter: corpids are letters, digits, - and _.
      if (!/^[A-Za-z0-9_-]+$/.test(authCorpId)) return null;
      const { data, error } = await admin
        .from("sso_directory_apps")
        .select(DIRECTORY_COLS)
        .eq("provider", provider)
        .or(`auth_corp_id.eq.${authCorpId},and(auth_corp_id.is.null,tenant_id.eq.${authCorpId})`)
        .limit(1);
      if (error) fail("read directory app", error);
      return data?.[0] ? directoryAppFromRow(data[0]) : null;
    },

    async saveDirectoryApp({ provider, tenantId, authCorpId, permanentCode, authorizedBy }) {
      const { error } = await admin.from("sso_directory_apps").upsert(
        {
          provider,
          tenant_id: tenantId,
          auth_corp_id: authCorpId,
          permanent_code: permanentCode,
          names_granted: false,
          last_checked_at: null,
          last_error: null,
          authorized_by: authorizedBy,
          updated_at: nowIso(),
        },
        { onConflict: "provider,tenant_id" },
      );
      if (error) fail("save directory app", error);
    },

    async rotateDirectoryAppSecret(provider, tenantId, permanentCode) {
      const { data, error } = await admin
        .from("sso_directory_apps")
        .update({ permanent_code: permanentCode, updated_at: nowIso() })
        .eq("provider", provider)
        .eq("tenant_id", tenantId)
        .select("tenant_id");
      if (error) fail("rotate directory app secret", error);
      return (data ?? []).length === 1;
    },

    async recordDirectoryCheck(provider, tenantId, { namesGranted, lastError }) {
      const { error } = await admin
        .from("sso_directory_apps")
        .update({ names_granted: namesGranted, last_error: lastError, last_checked_at: nowIso(), updated_at: nowIso() })
        .eq("provider", provider)
        .eq("tenant_id", tenantId);
      if (error) fail("record directory check", error);
    },

    async deleteDirectoryApp(provider, tenantId) {
      const { error } = await admin.from("sso_directory_apps").delete().eq("provider", provider).eq("tenant_id", tenantId);
      if (error) fail("delete directory app", error);
    },

    async identitiesNeedingName(provider, tenantId) {
      const { data, error } = await admin.rpc("sso_identities_needing_name", { p_provider: provider, p_tenant_id: tenantId });
      if (error) fail("list identities needing a name", error);
      return (data ?? []).map((r: any) => ({ subject: String(r.subject), userId: String(r.user_id) }));
    },

    async applyDirectoryName(userId, name) {
      const { data, error } = await admin.rpc("sso_apply_directory_name", { p_user_id: userId, p_name: name });
      if (error) fail("apply directory name", error);
      return data === true;
    },

    async resolveOrgManager(accessToken, teamId) {
      const caller = createClient(supabaseUrl, publishableKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        db: { schema: "amux" },
        realtime: REALTIME_TRANSPORT_OPTS,
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
      });
      const { data: userData, error: userErr } = await caller.auth.getUser(accessToken);
      const userId = userData?.user?.id;
      if (userErr || !userId) throw new ApiError(401, "unauthorized", "invalid access token");
      const { data: team, error: teamErr } = await caller.from("teams").select("oid").eq("id", teamId).maybeSingle();
      if (teamErr) fail("read team", teamErr);
      if (!team?.oid) throw new ApiError(404, "not_found", "team not found");
      const { data: isManager, error: mgrErr } = await caller.rpc("is_org_role_manager", { p_org_id: team.oid });
      if (mgrErr) fail("check org role", mgrErr);
      if (isManager !== true) {
        throw new ApiError(403, "forbidden", "only an organization owner or admin can manage enterprise sign-in");
      }
      return { userId, orgId: team.oid };
    },
  };
}
