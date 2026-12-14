import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Hono } from "hono";

import { createHonoRouterAdapter } from "../src/lib/hono-adapter.js";
import { registerSso } from "../src/lib/routes/sso.js";
import { createWecomClient } from "../src/lib/sso/wecom-client.js";
import {
  createWecomLinkManagement,
  type WecomLinkFlow,
  type WecomLinkManagementStore,
} from "../src/lib/sso/wecom-email-link-management.js";

const flowId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const challengeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const origin = "https://api.example.test";
const path = "/v1/auth/sso/wecom/email";
const stepUpFlowId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const wecomSession = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const token = (sub: string, sessionId: string) =>
  `x.${Buffer.from(JSON.stringify({ sub, session_id: sessionId })).toString("base64url")}.y`;

function fixture(options: {
  conflicting?: boolean; newAccount?: boolean; app?: boolean; refused?: "owner" | "other"; owner?: boolean; orgBound?: boolean;
} = {}) {
  const deliveries: { email: string; code: string }[] = [];
  const finishes: string[] = [];
  const completions: string[] = [];
  let flow: WecomLinkFlow | undefined;
  let prefillHash: string | null = null;
  let challenge: { email: string; challengeHash: string } | undefined;
  let proof: string | null = null;
  const binding = {
    tenantId: "tenant", orgId: "org", subject: "employee-1234", linkedAt: "2026-12-13T04:00:00Z",
    companyName: "Example Company",
  };
  let unlinked = false;
  let steppedUp = false;
  const notices: { email: string; subject: string }[] = [];

  const store: WecomLinkManagementStore = {
    otpStore: {
      async reserveChallenge(input) {
        proof = null;
        challenge = input;
        return challengeId;
      },
      async verifyChallenge(input) {
        if (input.flowId !== flow?.id || input.challengeId !== challengeId ||
            input.challengeHash !== challenge?.challengeHash) return false;
        proof = input.proofHash;
        return true;
      },
      async completeLink(input) {
        assert.equal(input.proofHash, proof);
        completions.push(input.flowId);
        if (options.refused) return { result: "account_unavailable" };
        return options.conflicting ? { result: "account_already_linked" } : { result: "linked", userId: "account" };
      },
    },
    async open(input) { return flow = { ...input, id: flowId, prefill_email: null }; },
    async browserFlow(id, hash) {
      return flow && id === flow.id && hash === flow.browser_hash ? flow : null;
    },
    async setPrefillState(_id, hash) { prefillHash = hash; return true; },
    async claimPrefillState(hash) {
      if (hash !== prefillHash) return null;
      prefillHash = null;
      return flow ?? null;
    },
    async setPrefill(_id, mail) { if (flow) flow.prefill_email = mail; },
    async confirmCandidate(_id, hash) { return hash === proof; },
    async readConfirmedCandidate(id, hash) {
      return id !== flow?.id || hash !== proof ? null : options.newAccount ? "new" : "existing";
    },
    async readChallenge(id, key) { return id === flow?.id && key === challengeId ? challenge?.email ?? null : null; },
    async account(token) {
      return { id: token, email: "owner@example.test", orgId: "org" };
    },
    async currentBinding(id) { return id === "account" && !unlinked ? binding : null; },
    async organizationBinding() { return options.orgBound ? { tenantId: "tenant", createdAt: binding.linkedAt } : null; },
    async mappedUser() { return { id: "account", linkedAt: binding.linkedAt }; },
    async directoryApp() { return { authCorpId: "tenant", permanentCode: "test-secret" }; },
    async ownsUnlinkFlow(id, key) { return key === flow?.id && id === flow?.initiated_by && flow?.purpose === "unlink"; },
    async linkRefusal(id, hash) { return id === flow?.id && hash === proof && options.refused === "owner" ? "owner" : null; },
    async isOrgOwner() { return !!options.owner; },
    async userEmail() { return "owner@example.test"; },
    async sessionNeedsStepUp(sessionId) { return sessionId === wecomSession && !steppedUp; },
    async openStepUp(userId, sessionId) {
      if (sessionId !== wecomSession) return null;
      flow = { ...binding, id: stepUpFlowId, tenant_id: "tenant", org_id: "org", binding_created_at: binding.linkedAt,
        expires_at: "", initiated_by: userId, browser_hash: null, prefill_email: null, sso_login_state: null,
        app_login_state: null, purpose: "unlink", target_linked_at: binding.linkedAt } as WecomLinkFlow;
      return stepUpFlowId;
    },
    async completeStepUp(userId, flowId, hash) {
      if (flowId !== stepUpFlowId || hash !== proof || userId !== flow?.initiated_by) return false;
      steppedUp = true;
      return true;
    },
    async unlink(id, key, hash) {
      if (!await this.ownsUnlinkFlow(id, key) || hash !== proof) return false;
      unlinked = true;
      return true;
    },
  };
  const client = createWecomClient({
    loadSuiteTicket: async () => null,
    fetchImpl: async (target) => {
      switch (new URL(String(target)).pathname) {
        case "/cgi-bin/gettoken": return Response.json({ errcode: 0, access_token: "test-token" });
        case "/cgi-bin/auth/getuserinfo":
          return Response.json({ errcode: 0, userid: "employee-1234", user_ticket: "test-ticket" });
        case "/cgi-bin/auth/getuserdetail":
          return Response.json({ errcode: 0, userid: "employee-1234", biz_mail: "business@example.test" });
        default: throw new Error("Unexpected WeCom call");
      }
    },
  });
  const service = createWecomLinkManagement({
    store, client, apiOrigin: origin, challengeKey: Buffer.alloc(32, 7),
    directoryAgents: { tenant: { corpId: "tenant", agentId: "1000001" } },
    deliverCode: async (input) => { deliveries.push(input); },
    notify: async ({ email, subject }) => { notices.push({ email, subject }); },
  });
  const request = (action: string, input: { cookie?: string; form?: Record<string, string>; url?: string } = {}) =>
    service.handleBrowser({
      method: input.form ? "POST" : "GET", action, url: new URL(input.url ?? origin + path),
      cookie: input.cookie, form: input.form && new URLSearchParams(input.form), source: "192.0.2.5",
      userAgent: "wxwork", finish: async (_flow, userId) => {
        finishes.push(userId);
        return Response.json({ userId });
      },
    });
  const start = () => service.beginBrowser({
    tenantId: binding.tenantId, orgId: binding.orgId, subject: binding.subject,
    bindingCreatedAt: binding.linkedAt,
    ...(options.app ? { appState: "app-state" } : { ssoState: "desktop-state" }),
  });
  async function browser() {
    const headers = (await start()).headers;
    const setCookie = headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /; Secure/i);
    const cookie = setCookie.split(";")[0]!;
    const response = await request("", { cookie });
    const body = await response.text();
    const csrf = body.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    assert.ok(csrf);
    const secret = cookie.split(".")[1]!;
    assert.equal(csrf, createHash("sha256").update(`wecom-link-csrf:${secret}`).digest("hex"));
    const submit = (action: string, payload: Record<string, string> = {}) =>
      request(action, { cookie, form: { csrf, ...payload } });
    return { body, cookie, submit };
  }
  return { service, request, browser, deliveries, finishes, completions, binding, start, notices };
}

test("scan starts empty; employee consent only prefills and OTP proves the submitted address", async () => {
  const { request, browser, deliveries, finishes } = fixture();
  const { body, cookie, submit } = await browser();
  assert.match(body, /name="email"[^>]+value=""/);
  assert.equal(deliveries.length, 0);
  await assert.rejects(() => request("send", { cookie, form: { csrf: "other", email: "x@example.test" } }));

  const authorization = new URL((await submit("prefill")).headers.get("location")!);
  assert.equal(authorization.searchParams.get("scope"), "snsapi_privateinfo");
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "test-code");
  await request("prefill-callback", { url: callback.href });
  await assert.rejects(() => request("prefill-callback", { url: callback.href }));
  assert.match(await (await request("", { cookie })).text(), /name="email"[^>]+value="business@example.test"/);
  assert.equal(deliveries.length, 0);

  const challenge = await submit("send", { email: "manual@example.test" });
  assert.match(await challenge.text(), /manual@example.test/);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.email, "manual@example.test");
  assert.match(await (await submit("verify", { challenge: challengeId, code: "bad" })).text(), /验证码无效/);
  assert.deepEqual(finishes, []);
  const result = await submit("verify", { challenge: challengeId, code: deliveries[0]!.code, email: "ignored@example.test" });
  assert.deepEqual(await result.json(), { userId: "account" });
  assert.deepEqual(finishes, ["account"]);
});

test("successful OTP cannot complete a sign-in when the account belongs to another WeCom identity", async () => {
  const { browser, deliveries, finishes } = fixture({ conflicting: true });
  const { submit } = await browser();
  await submit("send", { email: "manual@example.test" });
  const result = await submit("verify", { challenge: challengeId, code: deliveries[0]!.code });
  assert.match(await result.text(), /已经绑定了另一个企业微信/);
  assert.deepEqual(finishes, []);
});

test("an owner scanning from the login page is sent to settings", async () => {
  for (const [refused, expected] of [["owner", /在「设置 → 通用」里绑定企业微信/], ["other", /请确认它是本组织成员的账号/]] as const) {
    const { browser, deliveries, finishes } = fixture({ refused });
    const { submit } = await browser();
    await submit("send", { email: "someone@example.test" });
    const result = await submit("verify", { challenge: challengeId, code: deliveries[0]!.code });
    assert.match(await result.text(), expected);
    assert.deepEqual(finishes, []);
  }
});

test("organization owners link from settings and are told when they link; members are not mailed", async () => {
  const owner = fixture({ owner: true, orgBound: true });
  assert.deepEqual(await owner.service.status("someone"), { enabled: true, binding: null });
  assert.deepEqual(await owner.service.settingsAccount("someone"), { userId: "someone", orgId: "org" });
  const { submit } = await owner.browser();
  await submit("send", { email: "owner@example.test" });
  await submit("verify", { challenge: challengeId, code: owner.deliveries[0]!.code });
  assert.deepEqual(owner.notices.map((n) => n.subject), ["你的 TeamClu 账号已绑定企业微信"]);
  await owner.service.notifyOwnerSignIn("account");
  assert.equal(owner.notices.length, 2);

  const member = fixture({ orgBound: true });
  const flow = await member.browser();
  await flow.submit("send", { email: "member@example.test" });
  await flow.submit("verify", { challenge: challengeId, code: member.deliveries[0]!.code });
  await member.service.notifyOwnerSignIn("account");
  assert.deepEqual(member.notices, []);
});

test("a WeCom session re-verifies its mailbox before privileged changes; email sessions never do", async () => {
  const { service, deliveries } = fixture();
  const wecom = token("account", wecomSession);
  const email = token("account", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  assert.deepEqual(await service.stepUpStatus(email), { required: false });
  await service.requireFreshSession(email);
  await assert.rejects(() => service.sendStepUpCode(email, "192.0.2.5"));

  assert.deepEqual(await service.stepUpStatus(wecom), { required: true });
  await assert.rejects(() => service.requireFreshSession(wecom), /Verify your email again/);
  const ticket = await service.sendStepUpCode(wecom, "192.0.2.5");
  assert.equal(ticket.maskedEmail, "o•••@example.test");
  await assert.rejects(() => service.verifyStepUp(wecom, { ...ticket, code: "000000" === deliveries[0]!.code ? "111111" : "000000" }));
  await service.verifyStepUp(wecom, { flowId: ticket.flowId, challengeId: ticket.challengeId, code: deliveries[0]!.code });
  assert.deepEqual(await service.stepUpStatus(wecom), { required: false });
  await service.requireFreshSession(wecom);
});

test("App registration waits for confirmation after mailbox verification", async () => {
  const { browser, deliveries, finishes, completions } = fixture({ app: true, newAccount: true });
  const { submit } = await browser();
  await submit("send", { email: "new@example.test" });
  const verify = () => submit("verify", { challenge: challengeId, code: deliveries.at(-1)!.code });
  const first = await verify();
  assert.equal(first.headers.get("cache-control"), "no-store");
  const registration = await first.text();
  assert.match(registration, /注册 TeamClu 账号/);
  assert.match(registration, /new@example.test/);
  assert.match(registration, /https:\/\/teamclu\.ai\//);
  assert.deepEqual(completions, []);
  assert.deepEqual(finishes, []);
  const oldProof = registration.match(/name="proof" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(oldProof);

  await submit("send", { email: "changed@example.test" });
  const stale = await submit("create", { proof: oldProof });
  assert.match(await stale.text(), /不能关联企业微信/);
  assert.deepEqual(completions, []);
  const updated = await (await verify()).text();
  const proof = updated.match(/name="proof" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(proof);
  const created = await submit("create", { proof });
  assert.deepEqual(await created.json(), { userId: "account" });
  assert.deepEqual(completions, [flowId]);
  assert.deepEqual(finishes, ["account"]);
});

test("App login with an existing verified account proceeds through the existing association", async () => {
  const { browser, deliveries, completions } = fixture({ app: true });
  const { submit } = await browser();
  await submit("send", { email: "existing@example.test" });
  const result = await submit("verify", { challenge: challengeId, code: deliveries[0]!.code });
  assert.deepEqual(await result.json(), { userId: "account" });
  assert.deepEqual(completions, [flowId]);
});

test("unlink verifies the signed-in account's email and invalidates its previously linked App scope", async () => {
  const { service, deliveries, binding } = fixture();
  const { tenantId, orgId, linkedAt } = binding;
  const scope = { tenantId, orgId, linkedAt };
  assert.equal(await service.checkAppLink("account", scope), true);
  assert.equal((await service.status("account")).binding?.maskedMemberId, "••••1234");
  const ticket = await service.sendUnlinkCode("account", "192.0.2.5");
  assert.equal(ticket.maskedEmail, "o•••@example.test");
  assert.equal(deliveries[0]!.email, "owner@example.test");
  const input = { flowId: ticket.flowId, challengeId: ticket.challengeId, code: deliveries[0]!.code };
  await assert.rejects(() => service.unlink("other", input));
  await service.unlink("account", input);
  assert.equal((await service.status("account")).binding, null);
  assert.equal(await service.checkAppLink("account", scope), false);
});

test("Cloud API accepts registration confirmation only through the browser form", async () => {
  const { service, start, deliveries, completions } = fixture({ app: true, newAccount: true });
  const app = new Hono();
  const sso = {
    wecomLink: service,
    handleLoginCallback: start,
    finishWecomLink: async (_flow: WecomLinkFlow, userId: string) => Response.json({ userId }),
  };
  registerSso(createHonoRouterAdapter(app, {
    createRepository: () => ({}),
    createAuthRepository: () => ({ ssoService: () => sso }),
  }));
  const callback = await app.request(origin + "/v1/auth/sso/wecom/callback?state=test&code=test");
  assert.equal(callback.status, 302);
  const cookie = callback.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const form = await app.request(origin + path, { headers: { cookie } });
  const csrf = (await form.text()).match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(csrf);
  const response = await app.request(origin + path + "/send", {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ csrf, email: "route@example.test" }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /name="challenge"/);
  assert.equal(deliveries[0]?.email, "route@example.test");

  const post = (action: string, values: Record<string, string>) => app.request(origin + path + "/" + action, {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams(values),
  });
  const verified = await post("verify", { csrf, challenge: challengeId, code: deliveries[0]!.code });
  const proof = (await verified.text()).match(/name="proof" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(proof);
  assert.deepEqual(completions, []);
  assert.equal((await post("create", { csrf: "invalid", proof })).status, 400);
  assert.deepEqual(completions, []);
  const created = await post("create", { csrf, proof });
  assert.deepEqual(await created.json(), { userId: "account" });
  assert.deepEqual(completions, [flowId]);
});
