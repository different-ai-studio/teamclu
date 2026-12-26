import { test } from "node:test";
import assert from "node:assert/strict";
import { callUrl, matchesRule, matchesTemplate, readApiCall, readApiMatch } from "../../src/lib/approvals/api-call.js";
import { OutboundError, type OutboundRequest } from "../../src/lib/approvals/outbound.js";
import { makeApprovalService, type ActionRow, type ApprovalStore, type RequestRow, type SessionApprovalEvent } from "../../src/lib/approvals/service.js";

const call = (method: string, path: string, body?: unknown) => readApiCall({ method, path, body });
const hits = (rule: string, method: string, path: string) => {
  const [m, p] = rule.split(" ");
  return matchesRule(readApiMatch({ method: m, path: p }), call(method, path));
};

test("a rule matches by method and path", () => {
  assert.equal(hits("PATCH /customers/*", "PATCH", "/customers/C001"), true);
  assert.equal(hits("PATCH /customers/*", "PATCH", "/customers/C001/phone"), true);
  assert.equal(hits("PATCH /customers/*", "POST", "/customers/C001"), false);
  assert.equal(hits("PATCH /customers/*", "PATCH", "/customers"), false);
  assert.equal(hits("* /customers/*/phone", "PUT", "/customers/C001/phone"), true);
  assert.equal(hits("* /customers/*/phone", "PUT", "/customers/C001/name"), false);
  assert.equal(hits("POST /orders", "POST", "/orders?dry=1"), true);
  assert.equal(hits("* /*", "DELETE", "/anything/at/all"), true);
});

test("another spelling of the same endpoint still matches", () => {
  assert.equal(hits("POST /orders", "POST", "/orders/"), true);
  assert.equal(hits("POST /orders", "POST", "/Orders"), true);
  assert.equal(hits("POST /orders", "POST", "/%6Frders"), true);
});

test("a path that could disguise its target is refused", () => {
  for (const path of [
    "orders", "//orders", "/a//b", "/a/../orders", "/a/%2e%2e/orders", "/a%2Forders", "/a%5Corders", "/a%252Forders",
    "/orders;x=1", "/orders%3Bx", "/orders#x", "/订单", "https://evil.example.com/orders", "/a%zz", "/orders?_method=DELETE",
  ]) {
    assert.throws(() => call("POST", path), (e: any) => e.code === "validation_failed", path);
  }
});

test("only writes with a JSON body are accepted", () => {
  assert.throws(() => call("GET", "/orders"), /method/);
  assert.throws(() => call("POST", "/orders", "raw"), /body/);
  assert.throws(() => call("POST", "/orders", { _method: "DELETE" }), /_method/);
  assert.throws(() => call("POST", "/orders", { items: [{ id: 1234567890123456789 }] }), /integer/);
  assert.deepEqual(call("post", "/orders", { items: [{ price: 1.5 }] }).body, { items: [{ price: 1.5 }] });
});

test("a rule pattern must be a plain path", () => {
  for (const path of ["", "/", "customers", "/a//b", "/a/../b", "/a?x=1", "/a*", "/a/{id}"]) {
    assert.throws(() => readApiMatch({ method: "POST", path }), /match\.path/, path);
  }
  assert.throws(() => readApiMatch({ method: "GET", path: "/a" }), /match\.method/);
});

test("the url stays on the connection", () => {
  assert.equal(callUrl("https://crm.example.com/api", call("POST", "/orders?a=1")), "https://crm.example.com/api/orders?a=1");
});

test("a field-level action's endpoint is recognised", () => {
  const template = { method: "PATCH", path: "/customers/{customerId}" };
  assert.equal(matchesTemplate(template, call("PATCH", "/customers/C001/")), true);
  assert.equal(matchesTemplate(template, call("PATCH", "/customers/C001/tags")), false);
  assert.equal(matchesTemplate(template, call("PUT", "/customers/C001")), false);
});

// ── service ─────────────────────────────────────────────────────────────────

const AGENT = { userId: "u-agent", actorId: "a-agent", actorType: "agent" };
const LEAD = { userId: "u-lead", actorId: "a-lead", actorType: "member" };
const rule = (id: string, method: string, path: string): ActionRow => ({
  id, team_id: "t", code: `api.${id}`, name: `规则 ${id}`, kind: "api", params_schema: [], connection_id: "c",
  read_request: {} as any, write_request: { method, path } as any, version: 1, status: "active",
});
const change: ActionRow = {
  ...rule("change", "PATCH", "/customers/{id}/phone"), code: "customer.update_phone", kind: "change",
};

function world(opts: { rules?: ActionRow[]; direct?: boolean; status?: number; body?: string; fail?: Error; active?: boolean; approver?: boolean } = {}) {
  let caller = AGENT;
  const rules = opts.rules ?? [];
  const conn = {
    id: "c", team_id: "t", name: "crm", base_url: "https://crm.example.com", auth_header: "Authorization",
    secret_ciphertext: "sealed", status: "active", direct_calls: opts.direct ?? true,
  };
  const rows = new Map<string, RequestRow>();
  const sent: OutboundRequest[] = [];
  const events: SessionApprovalEvent[] = [];
  const store: ApprovalStore = {
    callerIdentity: async () => caller,
    isTeamAdmin: async () => false,
    getActionByCode: async (_t, code) => rules.find((r) => r.code === code) ?? null,
    getAction: async (id) => rules.find((r) => r.id === id) ?? null,
    getConnection: async () => ({ ...conn }),
    getConnectionByName: async (_t, name) => (name === conn.name ? { ...conn } : null),
    listActiveActions: async () => rules.filter((r) => r.status === "active"),
    isActiveMember: async () => opts.active ?? true,
    memberReason: async () => null,
    hasOtherApprover: async () => opts.approver ?? true,
    resolveTrigger: async () => ({ userId: "u-req", actorId: "a-req" }),
    insertRequest: async (row) => {
      const full = { ...row, id: `r-${rows.size + 1}`, created_at: "", decided_by_actor_id: null, decided_at: null, decision_note: null, executed_at: null, result_summary: null } as RequestRow;
      rows.set(full.id, full);
      return full;
    },
    getRequest: async (_t, id) => rows.get(id) ?? null,
    listRequests: async () => [...rows.values()],
    settle: async () => {},
    claim: async (id) => {
      const r = rows.get(id)!;
      if (r.status !== "pending") return "not_pending";
      rows.set(id, { ...r, status: "executing" });
      return "claimed";
    },
    reject: async () => "rejected",
    finish: async (id, status, result) => (rows.set(id, { ...rows.get(id)!, status, result_summary: result }), true),
    takeDueNotices: async () => [],
    ackNotice: async () => {},
  };
  const service = makeApprovalService({
    store, openSecret: () => "Bearer s3cret",
    send: async (req) => {
      sent.push(req);
      if (opts.fail) throw opts.fail;
      return { status: opts.status ?? 200, body: opts.body ?? '{"id":"O1"}', truncated: false };
    },
    postSessionEvent: async (e) => void events.push(e),
  });
  const submit = (method: string, path: string, body?: unknown) =>
    service.call("t", {
      connection: "crm", method, path, body, reason: "客户要求",
      sessionId: "22222222-2222-4222-8222-222222222222", triggerMessageId: "33333333-3333-4333-8333-333333333333",
    });
  return { service, rules, conn, rows, sent, events, submit, asLead: () => (caller = LEAD) };
}

test("a call no rule matches is sent at once with the cloud credential", async () => {
  const w = world({ rules: [rule("r", "PATCH", "/customers/*")], body: '{"echo":"Bearer s3cret"}' });
  const out: any = await w.submit("POST", "/orders", { sku: "A" });
  assert.equal(out.decision, "allow");
  assert.deepEqual(out.result, { httpStatus: 200, body: '{"echo":"***"}' });
  assert.equal(w.rows.size, 0);
  assert.equal(w.events.length, 0);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].url, "https://crm.example.com/orders");
  assert.equal(w.sent[0].headers.Authorization, "Bearer s3cret");
  assert.equal(w.sent[0].body, '{"sku":"A"}');
});

test("a matching call waits, shows the whole request, and is sent once after approval", async () => {
  const w = world({ rules: [rule("r", "PATCH", "/customers/*")] });
  const out: any = await w.submit("PATCH", "/customers/C001?notify=1", { phone: "139", tags: ["a"] });
  assert.equal(out.decision, "require_approval");
  assert.equal(w.sent.length, 0);
  assert.equal(out.request.params.request, "PATCH /customers/C001?notify=1");
  assert.deepEqual(JSON.parse(out.request.params.body), { phone: "139", tags: ["a"] });
  assert.equal(w.events[0].wake, false);
  w.asLead();
  const done = await w.service.approve("t", out.request.id, {});
  assert.equal(done.status, "succeeded");
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].url, "https://crm.example.com/customers/C001?notify=1");
  assert.equal(w.sent[0].headers["Idempotency-Key"], out.request.id);
  assert.equal(w.events[1].wake, true);
  await assert.rejects(w.service.approve("t", out.request.id, {}), (e: any) => e.code === "approval_not_pending");
  assert.equal(w.sent.length, 1);
});

test("the most specific rule decides", async () => {
  const w = world({ rules: [rule("all", "*", "/*"), rule("cust", "PATCH", "/customers/*")] });
  const out: any = await w.submit("PATCH", "/customers/C001");
  assert.equal(out.request.actionCode, "api.cust");
});

test("a disabled rule lets the call through", async () => {
  const w = world({ rules: [{ ...rule("r", "PATCH", "/customers/*"), status: "inactive" }] });
  assert.equal((await w.submit("PATCH", "/customers/C001")).decision, "allow");
});

test("an existing field-level action cannot be bypassed", async () => {
  const w = world({ rules: [change] });
  await assert.rejects(w.submit("PATCH", "/customers/C001/phone"), (e: any) =>
    e.code === "approval_action_required" && /customer\.update_phone/.test(e.message));
  assert.equal(w.sent.length, 0);
});

test("nothing is sent when the call is not allowed at all", async () => {
  const cases: Array<[Parameters<typeof world>[0], string]> = [
    [{ direct: false }, "direct_calls_disabled"],
    [{ active: false }, "approval_not_permitted"],
    [{ approver: false, rules: [rule("r", "*", "/*")] }, "no_eligible_approver"],
  ];
  for (const [opts, code] of cases) {
    const w = world(opts);
    await assert.rejects(w.submit("POST", "/orders"), (e: any) => e.code === code, code);
    assert.equal(w.sent.length, 0);
  }
});

test("a rule changed or direct calls turned off during review voids the request", async () => {
  for (const alter of [
    (w: ReturnType<typeof world>) => void (w.rules[0].version = 2),
    (w: ReturnType<typeof world>) => void (w.conn.direct_calls = false),
  ]) {
    const w = world({ rules: [rule("r", "*", "/*")] });
    const out: any = await w.submit("POST", "/orders");
    alter(w);
    w.asLead();
    assert.equal((await w.service.approve("t", out.request.id, {})).status, "stale");
    assert.equal(w.sent.length, 0);
  }
});

test("a direct call that failed or may have happened is an error, never retryable as 5xx", async () => {
  await assert.rejects(world({ status: 400, body: "bad sku" }).submit("POST", "/orders"),
    (e: any) => e.statusCode === 422 && /400: bad sku/.test(e.message));
  await assert.rejects(world({ status: 502 }).submit("POST", "/orders"),
    (e: any) => e.statusCode === 409 && e.code === "business_call_unknown");
  await assert.rejects(world({ fail: new OutboundError("uncertain", "timeout") }).submit("POST", "/orders"),
    (e: any) => e.statusCode === 409 && e.code === "business_call_unknown");
});

test("a rule cannot be submitted as a field-level action", async () => {
  const w = world({ rules: [rule("r", "*", "/*")] });
  await assert.rejects(w.service.submit("t", { action: "api.r", params: {} }), (e: any) => e.code === "approval_action_not_found");
});
