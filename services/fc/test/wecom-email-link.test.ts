import assert from "node:assert/strict";
import { test } from "node:test";

test("OTP verification carries no address from the browser and checks the stored flow", async () => {
  const { createWecomEmailLink } = await import("../src/lib/sso/wecom-email-link.js");
  let reservation: { email: string; challengeHash: string; sourceHash: string } | undefined;
  let code = "";
  let verifiedProofHash = "";
  const flow = createWecomEmailLink({
    challengeKey: Buffer.alloc(32, 12),
    store: {
      async reserveChallenge(args) {
        reservation = args;
        return "challenge";
      },
      async verifyChallenge(args) {
        assert.match(args.proofHash, /^[a-f0-9]{64}$/);
        assert.equal(args.challengeId, "challenge");
        if (args.challengeHash !== reservation?.challengeHash) return false;
        verifiedProofHash = args.proofHash;
        return true;
      },
      async completeLink(args) {
        assert.equal(args.proofHash, verifiedProofHash);
        assert.equal(args.flowId, "flow");
        return { result: "created", userId: "test-user" };
      },
    },
    deliverCode: async (args) => { code = args.code; },
  });
  assert.equal(await flow.sendEmailCode({
    flowId: "flow", email: " Employee@example.test ", source: "192.0.2.1",
  }), "challenge");
  assert.match(code, /^\d{6}$/);
  assert.equal(reservation?.email, "employee@example.test");
  assert.notEqual(reservation?.sourceHash, "192.0.2.1");
  assert.notEqual(reservation?.challengeHash, code);
  assert.equal(await flow.verifyEmailCode({ flowId: "other-flow", challengeId: "challenge", code }), null);
  const proof = await flow.verifyEmailCode({ flowId: "flow", challengeId: "challenge", code });
  assert.ok(proof);
  assert.notEqual(proof, verifiedProofHash);
  assert.deepEqual(await flow.completeEmailLink({ flowId: "flow", proof }), { result: "created", userId: "test-user" });
});

test("rejected reservation sends nothing and uncertain delivery does not expose provider details", async () => {
  const { createWecomEmailLink } = await import("../src/lib/sso/wecom-email-link.js");
  let reserved = false;
  let sends = 0;
  const flow = createWecomEmailLink({
    challengeKey: Buffer.alloc(32, 12),
    store: {
      reserveChallenge: async () => reserved ? "challenge" : null,
      verifyChallenge: async () => false,
      completeLink: async () => ({ result: "invalid_proof" }),
    },
    deliverCode: async () => {
      sends++;
      throw new Error("upstream error containing the body");
    },
  });
  const input = { flowId: "flow", email: "employee@example.test", source: "192.0.2.1" };
  assert.equal(await flow.sendEmailCode(input), null);
  assert.equal(sends, 0);
  reserved = true;
  assert.equal(await flow.sendEmailCode(input), "challenge");
  assert.equal(sends, 1);
});

test("PostgREST adapter exposes only structured results and sanitized errors", async () => {
  const { createSupabaseWecomEmailLinkStore } = await import("../src/lib/sso/wecom-email-link-store.js");
  let reply: { data: unknown; error: { code: string; message: string } | null } = {
    data: [{ result: "linked", user_id: "member" }], error: null,
  };
  const rpcCalls: string[] = [];
  const store = createSupabaseWecomEmailLinkStore({
    schema(name: string) {
      assert.equal(name, "amux");
      return {
        async rpc(name: string) {
          rpcCalls.push(name);
          return reply;
        },
      };
    },
  } as unknown as Parameters<typeof createSupabaseWecomEmailLinkStore>[0]);
  const args = { flowId: "flow", proofHash: "proof-hash" };
  assert.deepEqual(await store.completeLink(args), { result: "linked", userId: "member" });
  reply = { data: [{ result: "account_already_linked", user_id: null }], error: null };
  assert.deepEqual(await store.completeLink(args), { result: "account_already_linked" });
  reply = { data: null, error: { code: "22023", message: "private proof details" } };
  assert.deepEqual(await store.completeLink(args), { result: "invalid_proof" });
  reply = { data: null, error: { code: "42501", message: "database identity and sensitive input" } };
  await assert.rejects(() => store.completeLink(args), {
    message: "WeCom email verification is temporarily unavailable",
  });
  assert.deepEqual(rpcCalls, Array(4).fill("complete_wecom_email_link"));
});
