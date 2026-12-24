import { test } from "node:test";
import assert from "node:assert/strict";
import { makeApprovalService, type ApprovalStore, type RequestRow } from "../../src/lib/approvals/service.js";
import type { OutboundRequest } from "../../src/lib/approvals/outbound.js";

const TEAM = "team-a";
const SESSION = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "33333333-3333-4333-8333-333333333333";

const action = {
  id: "act-1", team_id: TEAM, code: "customer.update_phone", name: "修改客户手机号",
  params_schema: [
    { name: "customerId", label: "客户编号", type: "string" as const, required: true },
    { name: "phone", label: "新手机号", type: "string" as const, required: true },
  ],
  connection_id: "conn-1",
  read_request: { method: "GET" as const, path: "/customers/{customerId}", fields: { phone: "phone" } },
  write_request: { method: "PATCH" as const, path: "/customers/{customerId}", body: { phone: "{phone}" } },
  version: 1, status: "active",
};
const connection = {
  id: "conn-1", team_id: TEAM, name: "客户系统", base_url: "https://crm.example.com",
  auth_header: "Authorization", secret_ciphertext: "sealed", status: "active",
};

type Who = { userId: string; actorId: string; actorType: string };
const people: Record<string, Who> = {
  agent: { userId: "u-agent", actorId: "a-agent", actorType: "agent" },
  requester: { userId: "u-req", actorId: "a-req", actorType: "member" },
  lead: { userId: "u-lead", actorId: "a-lead", actorType: "member" },
};

function world(opts: { currentPhone?: string; writeStatus?: number; noOtherApprover?: boolean } = {}) {
  let caller: Who = people.agent;
  let phone = opts.currentPhone ?? "13800000000";
  const rows = new Map<string, RequestRow>();
  const writes: OutboundRequest[] = [];
  const store: ApprovalStore = {
    callerIdentity: async () => caller,
    isTeamAdmin: async () => false,
    getActionByCode: async (_t, code) => (code === action.code ? { ...action } : null),
    getAction: async () => ({ ...action }),
    getConnection: async () => ({ ...connection }),
    memberReason: async (_t, userId, _a, ability) =>
      (ability === "submit" && userId === "u-req") || (ability === "approve" && userId === "u-lead")
        ? null
        : "role_missing",
    hasOtherApprover: async (_t, _a, exclude) => !opts.noOtherApprover && exclude !== "u-lead",
    resolveTrigger: async () => ({ userId: "u-req", actorId: "a-req" }),
    insertRequest: async (row) => {
      const full = {
        ...row, id: `req-${rows.size + 1}`, created_at: "2026-12-24T00:00:00Z",
        decided_by_actor_id: null, decided_at: null, decision_note: null,
        executed_at: null, result_summary: null,
      } as RequestRow;
      rows.set(full.id, full);
      return full;
    },
    getRequest: async (_t, id) => rows.get(id) ?? null,
    listRequests: async () => [...rows.values()],
    settle: async () => {},
    claim: async (id, userId, actorId) => {
      const r = rows.get(id);
      if (!r) return "not_found";
      if (r.status !== "pending") return "not_pending";
      if (userId === r.requester_user_id) return "self_approval";
      if (userId !== "u-lead") return "approver_role_missing";
      rows.set(id, { ...r, status: "executing", decided_by_actor_id: actorId });
      return "claimed";
    },
    reject: async (id) => {
      const r = rows.get(id)!;
      rows.set(id, { ...r, status: "rejected" });
      return "rejected";
    },
    finish: async (id, status, result) => {
      const r = rows.get(id)!;
      if (r.status !== "executing") return false;
      rows.set(id, { ...r, status, result_summary: result });
      return true;
    },
  };
  const send = async (req: OutboundRequest) => {
    if (req.method === "GET") return { status: 200, body: JSON.stringify({ phone }), truncated: false };
    writes.push(req);
    return { status: opts.writeStatus ?? 200, body: "{}", truncated: false };
  };
  const service = makeApprovalService({ store, send, openSecret: () => "Bearer s", now: () => new Date("2026-12-24T00:00:00Z") });
  return {
    service, rows, writes,
    as: (who: keyof typeof people) => (caller = people[who]),
    changePhone: (p: string) => (phone = p),
  };
}

const submitBody = {
  action: "customer.update_phone",
  params: { customerId: "C001", phone: "13900000000" },
  reason: "客户来电要求更换",
  sessionId: SESSION,
  triggerMessageId: MESSAGE,
};

test("an agent submits on behalf of the person who asked it", async () => {
  const w = world();
  const out = await w.service.submit(TEAM, submitBody);
  assert.equal(out.decision, "require_approval");
  assert.equal(out.request.status, "pending");
  assert.deepEqual(out.request.beforeValues, { phone: "13800000000" });
  assert.equal(w.rows.get(out.request.id)!.requester_user_id, "u-req");
  assert.equal(w.rows.get(out.request.id)!.expires_at, "2026-12-25T00:00:00.000Z");
  assert.equal(w.writes.length, 0);
});

test("an agent submission needs the triggering message", async () => {
  const w = world();
  await assert.rejects(w.service.submit(TEAM, { ...submitBody, triggerMessageId: undefined }), /triggerMessageId/);
});

test("a person without the submit role is refused", async () => {
  const w = world();
  w.as("lead");
  await assert.rejects(w.service.submit(TEAM, submitBody), (e: any) => e.code === "approval_not_permitted");
});

test("no other approver means no request", async () => {
  const w = world({ noOtherApprover: true });
  await assert.rejects(w.service.submit(TEAM, submitBody), (e: any) => e.code === "no_eligible_approver");
  assert.equal(w.rows.size, 0);
});

test("the lead approves and the cloud writes exactly once", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  const done = await w.service.approve(TEAM, request.id, { note: "ok" });
  assert.equal(done.status, "succeeded");
  assert.equal(w.writes.length, 1);
  assert.equal(w.writes[0].headers["Idempotency-Key"], request.id);
  await assert.rejects(w.service.approve(TEAM, request.id, {}), (e: any) => e.code === "approval_not_pending");
  assert.equal(w.writes.length, 1);
});

test("an agent token cannot approve", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  await assert.rejects(w.service.approve(TEAM, request.id, {}), (e: any) => e.code === "human_member_required");
});

test("the requester cannot approve their own request", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("requester");
  await assert.rejects(w.service.approve(TEAM, request.id, {}), (e: any) => e.code === "self_approval_forbidden");
});

test("a value changed during review makes the request stale without writing", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.changePhone("13700000000");
  w.as("lead");
  const done = await w.service.approve(TEAM, request.id, {});
  assert.equal(done.status, "stale");
  assert.equal(w.writes.length, 0);
});

test("a 5xx answer is recorded as unknown", async () => {
  const w = world({ writeStatus: 502 });
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  assert.equal((await w.service.approve(TEAM, request.id, {})).status, "unknown");
});
