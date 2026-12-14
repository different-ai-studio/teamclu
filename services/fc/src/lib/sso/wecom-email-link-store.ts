import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "../http-utils.js";
import type { WecomLinkFlow, WecomLinkManagementStore } from "./wecom-email-link-management.js";
import { normalizeWecomLinkEmail } from "./wecom-client.js";
import type { WecomEmailLinkStore } from "./wecom-email-link.js";

export function createSupabaseWecomEmailLinkStore(client: SupabaseClient): WecomEmailLinkStore {
  const admin = client.schema("amux");
  const unavailable = () => new ApiError(503, "unavailable", "WeCom email verification is temporarily unavailable");
  return {
    async reserveChallenge({ flowId, email, challengeHash, sourceHash }) {
      const { data, error } = await admin.rpc("reserve_wecom_email_challenge", {
        p_flow_id: flowId, p_email: email, p_challenge_hash: challengeHash, p_source_hash: sourceHash,
      });
      if (error || (data !== null && typeof data !== "string")) throw unavailable();
      return data;
    },

    async verifyChallenge({ flowId, challengeId, challengeHash, proofHash }) {
      const { data, error } = await admin.rpc("verify_wecom_email_challenge", {
        p_flow_id: flowId, p_challenge_id: challengeId, p_challenge_hash: challengeHash, p_proof_hash: proofHash,
      });
      if (error || typeof data !== "boolean") throw unavailable();
      return data;
    },

    async completeLink({ flowId, proofHash }) {
      const { data, error } = await admin.rpc("complete_wecom_email_link", {
        p_flow_id: flowId, p_proof_hash: proofHash,
      });
      if (error?.code === "22023") return { result: "invalid_proof" };
      if (error || !Array.isArray(data) || data.length !== 1) throw unavailable();
      const { result, user_id: userId } = data[0] ?? {};
      switch (result) {
        case "created":
        case "linked":
        case "resolved":
          if (typeof userId !== "string" || !userId) throw unavailable();
          return { result, userId };
        case "invalid_proof":
        case "binding_changed":
        case "account_unavailable":
        case "account_changed":
        case "account_already_linked":
        case "identity_conflict":
          return { result };
        default:
          throw unavailable();
      }
    },
  };
}

export function createWecomLinkManagementStore(client: SupabaseClient): WecomLinkManagementStore {
  const admin = client.schema("amux");
  const rows = () => admin.from("wecom_email_link_flows");
  const statusFields = "id,tenant_id,org_id,subject,binding_created_at,expires_at,initiated_by,browser_hash,prefill_email,sso_login_state,app_login_state,purpose,target_linked_at";
  const valid = () => new Date().toISOString();
  const unavailable = () => new ApiError(503, "unavailable", "WeCom linking is temporarily unavailable");

  return {
    otpStore: createSupabaseWecomEmailLinkStore(client),
    async open(input) {
      // Keep just enough expired rows to enforce the OTP delivery window.
      const { error: pruneError } = await rows().delete().lt("expires_at", new Date(Date.now() - 10 * 60_000).toISOString());
      if (pruneError) throw unavailable();
      const { data, error } = await rows().insert(input).select(statusFields).single();
      if (error || !data) throw unavailable();
      return data as WecomLinkFlow;
    },
    async browserFlow(id, browserHash) {
      const { data, error } = await rows().select(statusFields).eq("id", id).eq("browser_hash", browserHash)
        .gt("expires_at", valid()).is("completed_at", null).maybeSingle();
      if (error) throw unavailable();
      return data as WecomLinkFlow | null;
    },
    async setPrefillState(id, stateHash) {
      const { data, error } = await rows().update({ prefill_state_hash: stateHash }).eq("id", id)
        .gt("expires_at", valid()).is("completed_at", null).select("id").maybeSingle();
      if (error) throw unavailable();
      return !!data;
    },
    async claimPrefillState(stateHash) {
      const { data, error } = await rows().update({ prefill_state_hash: null }).eq("prefill_state_hash", stateHash)
        .gt("expires_at", valid()).is("completed_at", null).select(statusFields).maybeSingle();
      if (error) throw unavailable();
      return data as WecomLinkFlow | null;
    },
    async setPrefill(id, bizMail) {
      const { error } = await rows().update({ prefill_email: bizMail }).eq("id", id).is("completed_at", null);
      if (error) throw unavailable();
    },
    async confirmCandidate(id, proofHash) {
      const { data, error } = await admin.rpc("confirm_wecom_email_candidate", { p_flow_id: id, p_proof_hash: proofHash });
      if (error) throw unavailable();
      return data === true;
    },
    async readConfirmedCandidate(id, proofHash) {
      // Read the candidate already pinned for this verified proof. Completion
      // rechecks the account under the existing transaction locks.
      const { data, error } = await rows().select("expected_user_id")
        .eq("id", id).eq("proof_hash", proofHash).gt("expires_at", valid()).is("completed_at", null).maybeSingle();
      if (error) throw unavailable();
      return data ? (data.expected_user_id ? "existing" : "new") : null;
    },
    async readChallenge(id, challengeId) {
      const { data, error } = await admin.from("wecom_email_link_challenges").select("email")
        .eq("flow_id", id).eq("id", challengeId).maybeSingle();
      if (error) throw unavailable();
      return data?.email ?? null;
    },
    async account(token) {
      const { data, error } = await client.auth.getUser(token);
      const user = data?.user;
      if (error || !user?.id) throw new ApiError(401, "unauthorized", "Valid account session required");
      const { data: member, error: memberError } = await client.schema("public").from("users").select("org_id")
        .eq("id", user.id).is("deleted_at", null).maybeSingle();
      if (memberError) throw unavailable();
      const email = user.email_confirmed_at ? normalizeWecomLinkEmail(user.email ?? "") : null;
      return { id: user.id, email, orgId: member?.org_id ?? null };
    },
    async currentBinding(id) {
      const { data, error } = await admin.from("sso_identities")
        .select("tenant_id,org_id,subject,verified_email_linked_at").eq("provider", "wecom")
        .eq("user_id", id).not("verified_email_linked_at", "is", null).maybeSingle();
      if (error) throw unavailable();
      if (!data) return null;
      const { data: binding, error: bindingError } = await admin.from("sso_org_bindings").select("tenant_name")
        .eq("provider", "wecom").eq("tenant_id", data.tenant_id).eq("org_id", data.org_id).maybeSingle();
      if (bindingError) throw unavailable();
      return {
        tenantId: data.tenant_id, orgId: data.org_id, subject: data.subject,
        linkedAt: data.verified_email_linked_at, companyName: binding?.tenant_name ?? null,
      };
    },
    async organizationBinding(orgId) {
      const { data, error } = await admin.from("sso_org_bindings").select("tenant_id,created_at")
        .eq("provider", "wecom").eq("org_id", orgId).limit(2);
      if (error) throw unavailable();
      return data?.length === 1 ? { tenantId: data[0].tenant_id, createdAt: data[0].created_at } : null;
    },
    async mappedUser(tenantId, subject, orgId) {
      const { data: link, error } = await admin.from("sso_identities")
        .select("user_id,verified_email_linked_at").eq("provider", "wecom")
        .eq("tenant_id", tenantId).eq("subject", subject).eq("org_id", orgId).maybeSingle();
      if (error) throw unavailable();
      if (!link) return null;
      if (link.verified_email_linked_at) {
        const { data: binding, error: bindingError } = await admin.from("sso_org_bindings").select("tenant_id")
          .eq("provider", "wecom").eq("tenant_id", tenantId).eq("org_id", orgId).maybeSingle();
        if (bindingError) throw unavailable();
        if (!binding) return null;
        const { data, error: policyError } = await admin.rpc("wecom_email_account_is_eligible", {
          p_user_id: link.user_id, p_org_id: orgId,
        });
        if (policyError) throw unavailable();
        return data === true ? { id: link.user_id, linkedAt: link.verified_email_linked_at } : null;
      }
      const { data: member, error: memberError } = await client.schema("public").from("users").select("id")
        .eq("id", link.user_id).eq("org_id", orgId).is("deleted_at", null).maybeSingle();
      if (memberError) throw unavailable();
      return member ? { id: member.id, linkedAt: null } : null;
    },
    async directoryApp(tenantId) {
      const { data, error } = await admin.from("sso_directory_apps").select("auth_corp_id,permanent_code")
        .eq("provider", "wecom").eq("tenant_id", tenantId).maybeSingle();
      if (error) throw unavailable();
      return data ? { authCorpId: data.auth_corp_id, permanentCode: data.permanent_code } : null;
    },
    async ownsUnlinkFlow(userId, flowId) {
      const { data, error } = await rows().select("id").eq("initiated_by", userId).eq("id", flowId)
        .eq("purpose", "unlink").is("completed_at", null).gt("expires_at", valid()).maybeSingle();
      if (error) throw unavailable();
      return !!data;
    },
    async linkRefusal(flowId, proofHash) {
      const { data, error } = await admin.rpc("wecom_email_link_refusal", { p_flow_id: flowId, p_proof_hash: proofHash });
      if (error) throw unavailable();
      return data === "owner" ? "owner" : null;
    },
    async isOrgOwner(userId, orgId) {
      const { data, error } = await admin.rpc("wecom_account_is_org_owner", { p_user_id: userId, p_org_id: orgId });
      if (error) throw unavailable();
      return data === true;
    },
    async userEmail(userId) {
      const { data, error } = await client.auth.admin.getUserById(userId);
      if (error || !data?.user?.email_confirmed_at) return null;
      return normalizeWecomLinkEmail(data.user.email ?? "");
    },
    async sessionNeedsStepUp(sessionId) {
      const { data, error } = await admin.rpc("wecom_session_needs_step_up", { p_session_id: sessionId });
      if (error) throw unavailable();
      return data === true;
    },
    async openStepUp(userId, sessionId, expiresAt) {
      const { data, error } = await admin.rpc("open_wecom_step_up_flow", {
        p_user_id: userId, p_session_id: sessionId, p_expires_at: expiresAt,
      });
      if (error) throw unavailable();
      return typeof data === "string" ? data : null;
    },
    async completeStepUp(userId, flowId, proofHash) {
      const { data, error } = await admin.rpc("complete_wecom_step_up", {
        p_user_id: userId, p_flow_id: flowId, p_proof_hash: proofHash,
      });
      if (error) throw unavailable();
      return data === true;
    },
    async unlink(userId, flowId, proofHash) {
      const { data, error } = await admin.rpc("unlink_wecom_account", {
        p_user_id: userId, p_flow_id: flowId, p_proof_hash: proofHash,
      });
      if (error) throw unavailable();
      return data === true;
    },
  };
}
