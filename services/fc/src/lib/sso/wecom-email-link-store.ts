import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "../http-utils.js";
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
