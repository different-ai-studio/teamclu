import { test } from "node:test";
import assert from "node:assert/strict";
import { makeApprovalService, type ApprovalStore, type RequestRow, type SessionApprovalEvent } from "../../src/lib/approvals/service.js";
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

function world(opts: { currentPhone?: string; writeStatus?: number; noOtherApprover?: boolean; finishThrowsOnce?: boolean; requesterCanApprove?: boolean } = {}) {
  let caller: Who = people.agent;
  let phone = opts.currentPhone ?? "13800000000";
  const rows = new Map<string, RequestRow>();
  const writes: OutboundRequest[] = [];
  const rejectCalls: string[] = [];
  const sessionEvents: SessionApprovalEvent[] = [];
  let failSessionPost = false;
  let failDelivery = false;
  let finishCalls = 0;
  const due = new Set<string>();
  const store: ApprovalStore = {
    callerIdentity: async () => caller,
    isTeamAdmin: async () => false,
    getActionByCode: async (_t, code) => (code === action.code ? { ...action } : null),
    getAction: async () => ({ ...action }),
    getConnection: async () => ({ ...connection }),
    getConnectionByName: async () => null,
    listActiveActions: async () => [],
    isActiveMember: async () => true,
    memberReason: async (_t, userId, actionId, ability) =>
      actionId === action.id &&
      ((ability === "submit" && userId === "u-req") ||
        (ability === "approve" && (userId === "u-lead" || (opts.requesterCanApprove && userId === "u-req"))))
        ? null
        : "role_missing",
    hasOtherApprover: async () => !opts.noOtherApprover,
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
    getRequest: async (teamId, id) => {
      const row = rows.get(id);
      return row && row.team_id === teamId ? row : null;
    },
    listRequests: async (teamId, opts) => {
      let list = [...rows.values()];
      if (opts.statuses) list = list.filter((r) => opts.statuses!.includes(r.status));
      if (opts.requesterUserId || opts.agentActorId) {
        list = list.filter(
          (r) =>
            (opts.agentActorId && r.agent_actor_id === opts.agentActorId) ||
            (opts.requesterUserId && r.requester_user_id === opts.requesterUserId),
        );
      }
      if (opts.excludeRequesterUserId) {
        list = list.filter((r) => r.requester_user_id !== opts.excludeRequesterUserId);
      }
      if (opts.approverUserId) {
        const kept: RequestRow[] = [];
        for (const r of list) {
          if ((await store.memberReason(teamId, opts.approverUserId, r.action_id, "approve")) === null) kept.push(r);
        }
        list = kept;
      }
      return list.slice(0, opts.limit);
    },
    settle: async () => {},
    claim: async (id, userId, actorId) => {
      const r = rows.get(id);
      if (!r) return "not_found";
      if (r.status !== "pending") return "not_pending";
      if (userId !== "u-lead" && !(opts.requesterCanApprove && userId === "u-req")) return "approver_role_missing";
      rows.set(id, { ...r, status: "executing", decided_by_actor_id: actorId });
      return "claimed";
    },
    reject: async (id) => {
      rejectCalls.push(id);
      const r = rows.get(id)!;
      rows.set(id, { ...r, status: "rejected" });
      if (r.session_id) due.add(id);
      return "rejected";
    },
    finish: async (id, status, result) => {
      finishCalls += 1;
      if (opts.finishThrowsOnce && finishCalls === 1) throw new Error("finish failed");
      const r = rows.get(id)!;
      if (r.status !== "executing") return false;
      rows.set(id, { ...r, status, result_summary: result });
      // The database owes the session every outcome until it is acknowledged.
      if (r.session_id) due.add(id);
      return true;
    },
    takeDueNotices: async () => [...due].map((id) => rows.get(id)!),
    ackNotice: async (id) => void due.delete(id),
  };
  const send = async (req: OutboundRequest) => {
    if (req.method === "GET") return { status: 200, body: JSON.stringify({ phone }), truncated: false };
    writes.push(req);
    return { status: opts.writeStatus ?? 200, body: "{}", truncated: false };
  };
  const service = makeApprovalService({
    store, send, openSecret: () => "Bearer s", now: () => new Date("2026-12-24T00:00:00Z"),
    postSessionEvent: async (event) => {
      if (failSessionPost) {
        failSessionPost = false;
        throw new Error("session post failed");
      }
      sessionEvents.push(event);
      if (failDelivery) {
        failDelivery = false;
        const delivered = Promise.reject(new Error("agent not reached"));
        delivered.catch(() => {});
        return { delivered };
      }
    },
  });
  return {
    service, rows, writes, rejectCalls, sessionEvents,
    due,
    expire: (id: string) => {
      rows.set(id, { ...rows.get(id)!, status: "expired" });
      due.add(id);
    },
    failNextSessionPost: () => { failSessionPost = true; },
    failNextDelivery: () => { failDelivery = true; },
    as: (who: keyof typeof people) => (caller = people[who]),
    changePhone: (p: string) => (phone = p),
    seedUnrelated: (n: number, actionId = action.id) => {
      for (let i = 0; i < n; i++) {
        const id = `other-${i + 1}`;
        rows.set(id, {
          id, team_id: TEAM, action_id: actionId, action_version: 1,
          requester_user_id: "u-other", requester_actor_id: "a-other", agent_actor_id: null,
          session_id: null, trigger_message_id: null,
          params: { customerId: "C999", phone: "13700000000" }, before_values: { phone: "13600000000" },
          reason: "other", status: "pending", decided_by_actor_id: null, decided_at: null, decision_note: null,
          executed_at: null, result_summary: null, expires_at: "2026-12-25T00:00:00.000Z",
          created_at: "2026-12-24T00:00:00Z",
        });
      }
    },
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

test("no eligible approver means no request", async () => {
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

test("the requester without the approve role cannot approve their own request", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("requester");
  await assert.rejects(w.service.approve(TEAM, request.id, {}), (e: any) => e.code === "approval_not_permitted");
});

test("the requester with the approve role can approve their own request", async () => {
  const w = world({ requesterCanApprove: true });
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("requester");
  const queue = await w.service.list(TEAM, "to_approve");
  assert.equal(queue.some((r) => r.id === request.id), true);
  const done = await w.service.approve(TEAM, request.id, { note: "ok" });
  assert.equal(done.status, "succeeded");
  assert.equal(w.writes.length, 1);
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

test("rejecting a request that getRequest does not return for this team is 404", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  await assert.rejects(
    w.service.reject("team-other", request.id, { note: "no" }),
    (e: any) => e.statusCode === 404 && e.code === "not_found",
  );
  assert.deepEqual(w.rejectCalls, []);
  assert.equal(w.rows.get(request.id)!.status, "pending");
});

test("a finish error after a successful write does not record the request as failed", async () => {
  const w = world({ finishThrowsOnce: true });
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  const done = await w.service.approve(TEAM, request.id, {});
  assert.equal(w.writes.length, 1);
  assert.equal(done.status, "succeeded");
  assert.equal(w.rows.get(request.id)!.status, "succeeded");
});

test("list mine still returns the caller's request when 200 unrelated rows fill the team cap", async () => {
  const w = world();
  w.seedUnrelated(200);
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("requester");
  const mine = await w.service.list(TEAM, "mine");
  assert.equal(mine.some((r) => r.id === request.id), true);
});

test("list to_approve still returns a request the caller can approve when 200 other pending rows fill the team cap", async () => {
  const w = world();
  w.seedUnrelated(200, "act-other");
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  const queue = await w.service.list(TEAM, "to_approve");
  assert.equal(queue.some((r) => r.id === request.id), true);
});

test("submitting from a session posts a pending card without waking the agent", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  assert.equal(w.sessionEvents.length, 1);
  assert.equal(w.sessionEvents[0].sessionId, SESSION);
  assert.equal(w.sessionEvents[0].triggerMessageId, MESSAGE);
  assert.equal(w.sessionEvents[0].wake, false);
  assert.equal(w.sessionEvents[0].request.id, request.id);
  assert.equal(w.sessionEvents[0].request.status, "pending");
});

test("approving posts the result into the original session and wakes the agent", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  const done = await w.service.approve(TEAM, request.id, { note: "ok" });
  assert.equal(done.status, "succeeded");
  assert.equal(w.sessionEvents.length, 2);
  assert.equal(w.sessionEvents[1].wake, true);
  assert.equal(w.sessionEvents[1].sessionId, SESSION);
  assert.equal(w.sessionEvents[1].agentActorId, "a-agent");
  assert.equal(w.sessionEvents[1].request.status, "succeeded");
});

test("rejecting posts the result into the original session and wakes the agent", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  await w.service.reject(TEAM, request.id, { note: "no" });
  assert.equal(w.sessionEvents.length, 2);
  assert.equal(w.sessionEvents[1].wake, true);
  assert.equal(w.sessionEvents[1].request.status, "rejected");
});

test("a human submit without a session does not post a session card", async () => {
  const w = world();
  w.as("requester");
  await w.service.submit(TEAM, {
    action: "customer.update_phone",
    params: { customerId: "C001", phone: "13900000000" },
    reason: "客户来电要求更换",
  });
  assert.equal(w.sessionEvents.length, 0);
});

test("a session post failure does not undo the approval", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.as("lead");
  w.failNextSessionPost();
  const done = await w.service.approve(TEAM, request.id, {});
  assert.equal(done.status, "succeeded");
  assert.equal(w.writes.length, 1);
});

test("a finish error after a stale re-read does not record the request as failed", async () => {
  const w = world({ finishThrowsOnce: true });
  const { request } = await w.service.submit(TEAM, submitBody);
  w.changePhone("13700000000");
  w.as("lead");
  const done = await w.service.approve(TEAM, request.id, {});
  assert.equal(w.writes.length, 0);
  assert.notEqual(done.status, "failed");
  assert.notEqual(w.rows.get(request.id)!.status, "failed");
});

test("a request that expired unattended is announced once and wakes the agent", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.expire(request.id);
  await w.service.deliverDueNotices();
  await w.service.deliverDueNotices();
  assert.equal(w.sessionEvents.length, 2);
  assert.equal(w.sessionEvents[1].request.status, "expired");
  assert.equal(w.sessionEvents[1].wake, true);
});

test("a notice that cannot be posted stays due and does not hold up the others", async () => {
  const w = world();
  const first = (await w.service.submit(TEAM, submitBody)).request.id;
  const second = (await w.service.submit(TEAM, submitBody)).request.id;
  w.expire(first);
  w.expire(second);
  w.failNextSessionPost();
  await w.service.deliverDueNotices();
  assert.deepEqual([...w.due], [first]);
  await w.service.deliverDueNotices();
  assert.equal(w.due.size, 0);
  assert.equal(w.sessionEvents.length, 4);
});

/** The approver's call does not wait for the acknowledgement. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

for (const [kind, status] of [["approve", "succeeded"], ["reject", "rejected"]] as const) {
  test(`${kind}: an announced result is acknowledged and not sent again`, async () => {
    const w = world();
    const { request } = await w.service.submit(TEAM, submitBody);
    w.as("lead");
    await w.service[kind](TEAM, request.id, { note: "x" });
    await settled();
    assert.equal(w.due.size, 0);
    await w.service.deliverDueNotices();
    assert.equal(w.sessionEvents.length, 2);
  });

  for (const how of ["failNextSessionPost", "failNextDelivery"] as const) {
    test(`${kind}: the result is retried after ${how}`, async () => {
      const w = world();
      const { request } = await w.service.submit(TEAM, submitBody);
      w.as("lead");
      w[how]();
      const done = await w.service[kind](TEAM, request.id, { note: "x" });
      await settled();
      assert.equal(done.status, status);
      assert.deepEqual([...w.due], [request.id]);

      const writes = w.writes.length;
      await w.service.deliverDueNotices();
      assert.equal(w.due.size, 0);
      assert.equal(w.sessionEvents.at(-1)!.request.status, status);
      assert.equal(w.sessionEvents.at(-1)!.wake, true);
      assert.equal(w.writes.length, writes, "retrying the notice must not repeat the business write");
    });
  }
}

test("a retry that does not reach the agent stays owed", async () => {
  const w = world();
  const { request } = await w.service.submit(TEAM, submitBody);
  w.expire(request.id);
  w.failNextDelivery();
  await w.service.deliverDueNotices();
  assert.deepEqual([...w.due], [request.id]);
  await w.service.deliverDueNotices();
  assert.equal(w.due.size, 0);
});
