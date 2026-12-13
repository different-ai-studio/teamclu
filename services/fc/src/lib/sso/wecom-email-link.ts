import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";

import { normalizeWecomLinkEmail } from "./wecom-client.js";

export type WecomEmailLinkCompletion =
  | { result: "created" | "linked" | "resolved"; userId: string }
  | { result: "invalid_proof" | "binding_changed" | "account_unavailable" | "account_changed" |
      "account_already_linked" | "identity_conflict" };

export interface WecomEmailLinkStore {
  reserveChallenge(args: {
    flowId: string;
    email: string;
    challengeHash: string;
    sourceHash: string;
  }): Promise<string | null>;
  verifyChallenge(args: {
    flowId: string;
    challengeId: string;
    challengeHash: string;
    proofHash: string;
  }): Promise<boolean>;
  completeLink(args: { flowId: string; proofHash: string }): Promise<WecomEmailLinkCompletion>;
}

const hashProof = (proof: string) => createHash("sha256").update(proof).digest("hex");

export function createWecomEmailLink(deps: {
  store: WecomEmailLinkStore;
  challengeKey: Buffer;
  deliverCode: (args: { email: string; code: string }) => Promise<void>;
}) {
  if (deps.challengeKey.length < 32) throw new Error("WeCom email challenge requires a 32-byte key");
  const challengeKey = Buffer.from(deps.challengeKey);

  function digest(purpose: string, ...parts: string[]) {
    return createHmac("sha256", challengeKey).update(JSON.stringify([purpose, ...parts])).digest("hex");
  }

  return {
    /** Call only after the initiating browser's transaction has been validated. */
    async sendEmailCode(args: { flowId: string; email: string; source: string }): Promise<string | null> {
      const email = normalizeWecomLinkEmail(args.email);
      if (!email || !args.source) return null;
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      const challengeId = await deps.store.reserveChallenge({
        flowId: args.flowId,
        email,
        challengeHash: digest("otp", args.flowId, code),
        sourceHash: digest("source", args.source),
      });
      if (!challengeId) return null;
      try {
        await deps.deliverCode({ email, code });
      } catch {
        // Delivery may have succeeded before the provider returned an error.
        // Leave the reservation valid and preserve the resend cooldown, without
        // forwarding the provider's error, which may contain the message body.
      }
      return challengeId;
    },

    /** Returns a server-side proof for completion. Never put it in a redirect. */
    async verifyEmailCode(args: { flowId: string; challengeId: string; code: string }): Promise<string | null> {
      const proof = randomBytes(32).toString("hex");
      const verified = await deps.store.verifyChallenge({
        flowId: args.flowId,
        challengeId: args.challengeId,
        challengeHash: digest("otp", args.flowId, args.code.slice(0, 7)),
        proofHash: hashProof(proof),
      });
      return verified ? proof : null;
    },

    async completeEmailLink(args: { flowId: string; proof: string }): Promise<WecomEmailLinkCompletion> {
      if (!/^[a-f0-9]{64}$/.test(args.proof)) return { result: "invalid_proof" };
      return deps.store.completeLink({ flowId: args.flowId, proofHash: hashProof(args.proof) });
    },
  };
}
