import { ApiError } from "../http-utils.js";
import type { WecomAppFlowRow, WecomAppFlowStore } from "./wecom-app-flow.js";

const FLOWS = "wecom_app_login_flows";
const SPENT_CODES = "wecom_app_login_spent_codes";

function fail(operation: string): never {
  throw new ApiError(500, "internal", `WeCom app login storage failed: ${operation}`);
}

function mapFlow(row: any): WecomAppFlowRow | null {
  if (!row) return null;
  return {
    state: row.state,
    appId: row.app_id,
    orgId: row.org_id,
    tenantId: row.tenant_id,
    origin: row.origin,
    next: row.next,
    mode: row.mode,
    browserHash: row.browser_hash,
    expiresAt: row.expires_at,
    callbackAt: row.callback_at,
    consumedAt: row.consumed_at,
    handoffHash: row.handoff_hash,
    userId: row.user_id,
    linkedAt: row.linked_at ?? null,
  };
}

export function createWecomAppFlowStore(admin: any): WecomAppFlowStore {
  return {
    async create(flow) {
      // These short-lived rows need no retention. The expiry indexes keep
      // cleanup bounded to old flows and codes even on active deployments.
      const now = new Date().toISOString();
      const [{ error: flowCleanup }, { error: codeCleanup }] = await Promise.all([
        admin.from(FLOWS).delete().lt("expires_at", now),
        admin.from(SPENT_CODES).delete().lt("expires_at", now),
      ]);
      if (flowCleanup || codeCleanup) fail("remove expired entries");

      const { error } = await admin.from(FLOWS).insert({
        state: flow.state, app_id: flow.appId, org_id: flow.orgId, tenant_id: flow.tenantId,
        origin: flow.origin, next: flow.next, mode: flow.mode, browser_hash: flow.browserHash,
        expires_at: flow.expiresAt,
      });
      if (error) fail("create flow");
    },

    async claimCallback(state, now) {
      const { data, error } = await admin.from(FLOWS).update({ callback_at: now })
        .eq("state", state).is("callback_at", null).gt("expires_at", now).select().maybeSingle();
      if (error) fail("claim callback");
      return mapFlow(data);
    },

    async finishCallback(state, result) {
      const { data, error } = await admin.from(FLOWS).update({
        handoff_hash: result.handoffHash, user_id: result.userId, expires_at: result.expiresAt,
        ...(result.linkedAt ? { linked_at: result.linkedAt } : {}),
      }).eq("state", state).gt("expires_at", new Date().toISOString())
        .not("callback_at", "is", null).is("handoff_hash", null).select("state").maybeSingle();
      if (error || !data) fail("publish handoff");
    },

    async readHandoff(hash, browserHash, now) {
      const { data, error } = await admin.from(FLOWS).select()
        .eq("handoff_hash", hash).eq("browser_hash", browserHash)
        .is("consumed_at", null).gt("expires_at", now).maybeSingle();
      if (error) fail("read handoff");
      return mapFlow(data);
    },

    async consumeHandoff(hash, browserHash) {
      const { data, error } = await admin.rpc("consume_wecom_app_login_handoff", {
        p_hash: hash, p_browser_hash: browserHash,
      });
      if (error) fail("consume handoff");
      return data === true;
    },

    async consumeAppCode(jti, expiresAt, scope) {
      const { data, error } = await admin.rpc("consume_wecom_app_login_code", {
        p_id: jti, p_expires_at: expiresAt, p_org_id: scope.orgId, p_tenant_id: scope.tenantId,
      });
      if (error) fail("consume app code");
      return data === true;
    },
  };
}
