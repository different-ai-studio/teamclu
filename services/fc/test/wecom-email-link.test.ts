import assert from "node:assert/strict";
import { test } from "node:test";

import { createWecomClient, wecomBusinessEmailAuthorizationUrl } from "../src/lib/sso/wecom-client.js";

const args = {
  corpId: "wp-directory-tenant",
  secret: "directory-secret",
  code: "authorization-code",
  expectedSubject: "provider-member",
};

function clientFor(details: Record<string, unknown>, userId = args.expectedSubject, ticket: string | null = "member-ticket",
  mappedUserId?: string) {
  const calls: string[] = [];
  const client = createWecomClient({
    loadSuiteTicket: async () => null,
    fetchImpl: async (target, init) => {
      const url = new URL(String(target));
      calls.push(url.pathname);
      if (url.pathname === "/cgi-bin/gettoken") {
        assert.equal(url.searchParams.get("corpid"), args.corpId);
        assert.equal(url.searchParams.get("corpsecret"), args.secret);
        return Response.json({ errcode: 0, access_token: "app-token" });
      }
      assert.equal(url.searchParams.get("access_token"), "app-token");
      if (url.pathname === "/cgi-bin/auth/getuserinfo") {
        assert.equal(url.searchParams.get("code"), args.code);
        return Response.json({ errcode: 0, userid: userId, user_ticket: ticket });
      }
      if (url.pathname === "/cgi-bin/batch/userid_to_openuserid") {
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), { userid_list: [userId] });
        return Response.json({
          errcode: 0,
          open_userid_list: mappedUserId ? [{ userid: userId, open_userid: mappedUserId }] : [],
        });
      }
      assert.equal(url.pathname, "/cgi-bin/auth/getuserdetail");
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { user_ticket: "member-ticket" });
      return Response.json({ errcode: 0, userid: userId, ...details });
    },
  });
  return { client, calls };
}

test("business email authorization requests interactive OAuth for the corporate application", () => {
  const url = new URL(wecomBusinessEmailAuthorizationUrl({
    corpId: "ww-tenant", agentId: "1000001", state: "one-time-state",
    redirectUri: "https://api.example.test/v1/auth/sso/wecom/email/callback",
  }));
  assert.equal(url.origin + url.pathname, "https://open.weixin.qq.com/connect/oauth2/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    appid: "ww-tenant", agentid: "1000001",
    redirect_uri: "https://api.example.test/v1/auth/sso/wecom/email/callback",
    response_type: "code", scope: "snsapi_privateinfo", state: "one-time-state",
  });
  assert.equal(url.hash, "#wechat_redirect");
});

test("only the approved member's nonempty business email is usable", async () => {
  const { client } = clientFor({ email: "personal@example.test", biz_mail: "  Employee@example.test  " });
  assert.deepEqual(await client.readBusinessEmail(args), { bizMail: "employee@example.test" });
  for (const payload of [
    { email: "personal@example.test" },
    { email: "personal@example.test", biz_mail: "  " },
    { biz_mail: "not-an-address" },
    { biz_mail: "internal@teamclu.wecom" },
    { biz_mail: "employee@example.test,other" },
  ]) {
    assert.deepEqual(await clientFor(payload).client.readBusinessEmail(args), { bizMail: null });
  }
});

test("missing ticket and wrong member never request sensitive details", async () => {
  for (const fixture of [
    clientFor({}, "somebody-else"),
    clientFor({}, args.expectedSubject, null),
  ]) {
    assert.deepEqual(await fixture.client.readBusinessEmail(args), { bizMail: null });
    assert.ok(!fixture.calls.includes("/cgi-bin/auth/getuserdetail"));
  }
  assert.deepEqual(await clientFor({
    userid: "somebody-else", biz_mail: "other@example.test",
  }).client.readBusinessEmail(args), { bizMail: null });
});

test("legacy employee ID must resolve to the original provider subject before reading business email", async () => {
  const details = { biz_mail: "employee@example.test" };
  const valid = clientFor(details, "company-member", "member-ticket", args.expectedSubject);
  assert.deepEqual(await valid.client.readBusinessEmail(args), { bizMail: "employee@example.test" });
  assert.deepEqual(valid.calls.slice(-2), ["/cgi-bin/batch/userid_to_openuserid", "/cgi-bin/auth/getuserdetail"]);
  const mismatch = clientFor(details, "another-member", "member-ticket", "different-provider-member");
  assert.deepEqual(await mismatch.client.readBusinessEmail(args), { bizMail: null });
  assert.ok(!mismatch.calls.includes("/cgi-bin/auth/getuserdetail"));
});

test("employee OAuth errors retain no provider response, email or credentials", async () => {
  const { client } = clientFor({ errcode: 48002, errmsg: "Employee@example.test authorization-code" });
  await assert.rejects(() => client.readBusinessEmail(args), {
    message: "WeCom business email could not be read",
  });
});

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
