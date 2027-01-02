import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { importSPKI, jwtVerify } from "jose";
import {
  makeApprovalService, type ActionRow, type ApprovalStore, type ConnectionRow, type RequestRow,
  type SessionApprovalEvent, type TokenCallRow, type TokenStore,
} from "../../src/lib/approvals/service.js";
import { newSigningKey, signApprovalToken } from "../../src/lib/approvals/signing-key.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SESSION = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "33333333-3333-4333-8333-333333333333";
const AGENT = { userId: "u-agent", actorId: "a-agent", actorType: "agent" };
const OTHER_AGENT = { userId: "u-agent-2", actorId: "a-agent-2", actorType: "agent" };
const LEAD = { userId: "u-lead", actorId: "a-lead", actorType: "member" };
const NOW = new Date("2026-12-31T08:00:00Z");
const is = (status: number, code: string) => (e: any) => e.statusCode === status && e.code === code;

type Opts = {
  mode?: "forward" | "token"; connStatus?: string; approver?: boolean; active?: boolean;
  emails?: Record<string, string | null>; trigger?: { reason: string };
};

async function world(opts: Opts = {}) {
  const key = await newSigningKey();
  let caller = AGENT;
  let now = NOW;
  const conn: ConnectionRow = {
    id: "c", team_id: "t", name: "crm", base_url: "https://crm.example.com", auth_header: "",
    secret_ciphertext: key.sealedPrivateKey, status: opts.connStatus ?? "active", direct_calls: false,
    mode: opts.mode ?? "token", signing_key_id: key.keyId,
  } as ConnectionRow;
  const builtin: ActionRow = {
    id: "act", team_id: "t", code: "connection.token_c", name: "crm", kind: "api", params_schema: [],
    connection_id: "c", read_request: {} as any, write_request: {} as any, version: 1, status: "active",
  };
  const emails: Record<string, string | null> = {
    "u-req": "li@example.com", "u-lead": "chen@example.com", ...(opts.emails ?? {}),
  };
  const rows = new Map<string, RequestRow>();
  const calls = new Map<string, TokenCallRow>();
  const events: Array<SessionApprovalEvent & { status: string }> = [];
  const acked: string[] = [];

  const store: ApprovalStore = {
    callerIdentity: async () => caller,
    isTeamAdmin: async () => false,
    getActionByCode: async () => null,
    getAction: async (id) => (id === builtin.id ? { ...builtin } : null),
    getConnection: async () => ({ ...conn }),
    getConnectionByName: async (_t, name) => (name === conn.name ? { ...conn } : null),
    listActiveActions: async () => [],
    isActiveMember: async () => opts.active ?? true,
    memberReason: async () => null,
    hasOtherApprover: async () => opts.approver ?? true,
    resolveTrigger: async () => opts.trigger ?? { userId: "u-req", actorId: "a-req" },
    insertRequest: async (row) => {
      const full = {
        ...row, id: randomUUID(), created_at: "", decided_by_actor_id: null, decided_at: null,
        decision_note: null, executed_at: null, result_summary: null,
      } as RequestRow;
      rows.set(full.id, full);
      return full;
    },
    getRequest: async (_t, id) => rows.get(id) ?? null,
    listRequests: async () => [...rows.values()],
    settle: async () => {
      for (const [id, r] of rows) {
        if ((r.status === "pending" || r.status === "approved") && new Date(r.expires_at) <= now) {
          rows.set(id, { ...r, status: "expired" });
        }
      }
    },
    // What the database does for a token connection: approved, not executing.
    claim: async (id, userId, actorId, note) => {
      const r = rows.get(id);
      if (!r) return "not_found";
      if (r.status !== "pending") return "not_pending";
      rows.set(id, {
        ...r, status: "approved", decided_by_user_id: userId, decided_by_actor_id: actorId,
        decided_at: now.toISOString(), decision_note: note,
      });
      return "approved";
    },
    reject: async () => "rejected",
    finish: async (id, status, result) => {
      const r = rows.get(id);
      if (!r || r.status !== "executing") return false;
      rows.set(id, { ...r, status, result_summary: result });
      return true;
    },
    takeDueNotices: async () => [],
    ackNotice: async (id) => void acked.push(id),
  };

  const tokenStore: TokenStore = {
    verifiedEmail: async (userId) => emails[userId] ?? null,
    actorName: async (actorId) => (actorId === "a-agent" ? "销售助手" : null),
    builtinAction: async (connectionId) => (connectionId === conn.id ? { ...builtin } : null),
    insertCall: async (row) => {
      const full: TokenCallRow = {
        ...row, id: randomUUID(), issued_at: now.toISOString(), outcome: null, http_status: null, reported_at: null,
      };
      calls.set(full.id, full);
      return full;
    },
    getCall: async (teamId, id) => {
      const c = calls.get(id);
      return c && c.team_id === teamId ? c : null;
    },
    reportCall: async (id, outcome, httpStatus) => {
      const c = calls.get(id);
      if (!c || c.outcome !== null) return null;
      const done = { ...c, outcome, http_status: httpStatus, reported_at: now.toISOString() };
      calls.set(id, done);
      return done;
    },
    takeForAgent: async (requestId, agentActorId) => {
      const r = rows.get(requestId);
      if (!r || r.agent_actor_id !== agentActorId) return "not_found";
      if (r.status !== "approved") return "not_approved";
      if (new Date(r.expires_at) <= now) {
        rows.set(requestId, { ...r, status: "expired" });
        return "expired";
      }
      rows.set(requestId, { ...r, status: "executing" });
      return "taken";
    },
  };

  const service = makeApprovalService({
    store,
    openSecret: () => "unused",
    send: async () => {
      throw new Error("the cloud never calls a token connection");
    },
    now: () => now,
    postSessionEvent: async (e) => {
      events.push({ ...e, status: (e as any).request?.status ?? "" });
      return { delivered: Promise.resolve() };
    },
    tokens: {
      store: tokenStore,
      sign: (c, claims) => signApprovalToken(c.secret_ciphertext, c.signing_key_id ?? "", claims),
    },
  });

  const ask = (over: Record<string, unknown> = {}) =>
    service.issueToken("t", {
      connection: "crm", method: "PATCH", path: "/customers/C001?notify=1", bodySha256: sha('{"phone":"139"}'),
      reason: "客户来电要求更换", sessionId: SESSION, triggerMessageId: MESSAGE, ...over,
    });
  const verify = async (token: string) =>
    jwtVerify(token, await importSPKI(key.publicKeyPem, "ES256"), {
      issuer: "teamclu", audience: "crm", currentDate: now,
    });
  /** Ask, be held by the business system, and have the lead approve. */
  const approved = async (bodyText = '{"phone":"139"}') => {
    const grant = await ask({ bodySha256: sha(bodyText) });
    const held: any = await service.reportTokenResult("t", grant.callId, {
      outcome: "approval_required", httpStatus: 403, bodyText,
    });
    caller = LEAD;
    await service.approve("t", held.request.id, { note: "同意" });
    caller = AGENT;
    return held.request.id as string;
  };

  return {
    service, conn, builtin, key, rows, calls, events, acked, ask, verify, approved,
    as: (who: typeof AGENT) => (caller = who),
    at: (when: Date) => (now = when),
  };
}

// ── issuing ─────────────────────────────────────────────────────────────────

test("a token says who asked and which one request it is for", async () => {
  const w = await world();
  const grant = await w.ask();
  assert.equal(grant.baseUrl, "https://crm.example.com");
  assert.equal(grant.expiresAt, "2026-12-31T08:05:00.000Z");

  const { payload, protectedHeader } = await w.verify(grant.token);
  assert.deepEqual(protectedHeader, { alg: "ES256", kid: w.key.keyId, typ: "JWT" });
  assert.equal(payload.jti, grant.callId);
  assert.equal(payload.requester, "li@example.com");
  assert.equal(payload.agent, "销售助手");
  assert.equal(payload.method, "PATCH");
  assert.equal(payload.path, "/customers/C001?notify=1");
  assert.equal(payload.body_sha256, sha('{"phone":"139"}'));
  assert.equal(payload.exp! - payload.iat!, 300);
  assert.equal("approver" in payload, false);
});

test("the record of a token has the digest and no body", async () => {
  const w = await world();
  const grant = await w.ask({ body: { phone: "139" } });
  const call = w.calls.get(grant.callId)!;
  assert.equal(call.body_sha256, sha('{"phone":"139"}'));
  assert.equal(call.requester_user_id, "u-req");
  assert.equal(call.agent_actor_id, "a-agent");
  assert.equal(call.session_id, SESSION);
  assert.equal(call.trigger_message_id, MESSAGE);
  assert.equal(call.request_id, null);
  assert.equal(call.outcome, null);
  assert.equal(JSON.stringify(call).includes("139"), false);
});

test("a token lasts five minutes", async () => {
  const w = await world();
  const grant = await w.ask();
  w.at(new Date(NOW.getTime() + 301_000));
  await assert.rejects(w.verify(grant.token), /exp/);
});

test("nothing is signed for a request that is not well formed", async () => {
  const w = await world();
  const bad = is(400, "validation_failed");
  await assert.rejects(w.ask({ method: "GET" }), bad);
  await assert.rejects(w.ask({ path: "https://evil.example.com/x" }), bad);
  await assert.rejects(w.ask({ path: "/a/../b" }), bad);
  await assert.rejects(w.ask({ bodySha256: "abc" }), bad);
  await assert.rejects(w.ask({ bodySha256: sha("x").toUpperCase() }), bad);
  await assert.rejects(w.ask({ connection: "" }), bad);
  await assert.rejects(w.ask({ sessionId: undefined }), bad);
  assert.equal(w.calls.size, 0);
});

test("only an agent answering a person gets a token", async () => {
  const w = await world();
  w.as(LEAD);
  await assert.rejects(w.ask(), is(403, "forbidden"));

  const unknown = await world({ trigger: { reason: "not_a_human_message" } });
  await assert.rejects(unknown.ask(), is(403, "requester_unresolved"));

  const left = await world({ active: false });
  await assert.rejects(left.ask(), is(403, "approval_not_permitted"));
});

test("a connection the cloud sends for answers with its own code", async () => {
  const w = await world({ mode: "forward" });
  await assert.rejects(w.ask(), is(409, "approval_connection_forward_mode"));
  assert.equal(w.calls.size, 0);
});

test("a missing or disabled connection signs nothing", async () => {
  const w = await world();
  await assert.rejects(w.ask({ connection: "erp" }), is(404, "not_found"));
  const off = await world({ connStatus: "disabled" });
  await assert.rejects(off.ask(), is(409, "approval_connection_unavailable"));
});

test("a requester without a verified email gets no token", async () => {
  const w = await world({ emails: { "u-req": null } });
  await assert.rejects(w.ask(), is(409, "requester_email_missing"));
  assert.equal(w.calls.size, 0);
});

test("token connections answer 501 where they are not wired up", async () => {
  const w = await world();
  const bare = makeApprovalService({
    store: {
      callerIdentity: async () => AGENT,
      resolveTrigger: async () => ({ userId: "u-req", actorId: "a-req" }),
      isActiveMember: async () => true,
      getConnectionByName: async () => ({ ...w.conn }),
    } as unknown as ApprovalStore,
    openSecret: () => "", send: async () => ({ status: 200, body: "", truncated: false }),
  });
  await assert.rejects(
    bare.issueToken("t", {
      connection: "crm", method: "POST", path: "/orders", bodySha256: sha(""), sessionId: SESSION, triggerMessageId: MESSAGE,
    }),
    is(501, "not_supported"),
  );
});

// ── reporting ───────────────────────────────────────────────────────────────

test("a plain outcome is recorded and makes no request", async () => {
  const w = await world();
  const grant = await w.ask();
  const out = await w.service.reportTokenResult("t", grant.callId, { outcome: "succeeded", httpStatus: 200 });
  assert.deepEqual(out, { recorded: true });
  assert.equal(w.calls.get(grant.callId)!.outcome, "succeeded");
  assert.equal(w.calls.get(grant.callId)!.http_status, 200);
  assert.equal(w.rows.size, 0);
  assert.equal(w.events.length, 0);
});

test("an outcome is recorded once", async () => {
  const w = await world();
  const grant = await w.ask();
  await w.service.reportTokenResult("t", grant.callId, { outcome: "unknown", httpStatus: null });
  await assert.rejects(
    w.service.reportTokenResult("t", grant.callId, { outcome: "succeeded", httpStatus: 200 }),
    is(409, "approval_token_already_reported"),
  );
  assert.equal(w.calls.get(grant.callId)!.outcome, "unknown");
});

test("only the agent the token was signed for may report", async () => {
  const w = await world();
  const grant = await w.ask();
  const gone = is(404, "not_found");
  w.as(OTHER_AGENT);
  await assert.rejects(w.service.reportTokenResult("t", grant.callId, { outcome: "succeeded", httpStatus: 200 }), gone);
  w.as(LEAD);
  await assert.rejects(w.service.reportTokenResult("t", grant.callId, { outcome: "succeeded", httpStatus: 200 }), gone);
  w.as(AGENT);
  await assert.rejects(w.service.reportTokenResult("t2", grant.callId, { outcome: "succeeded", httpStatus: 200 }), gone);
  await assert.rejects(w.service.reportTokenResult("t", "not-a-uuid", { outcome: "succeeded", httpStatus: 200 }), gone);
  assert.equal(w.calls.get(grant.callId)!.outcome, null);
});

test("a report has to be well formed", async () => {
  const w = await world();
  const grant = await w.ask();
  const bad = is(400, "validation_failed");
  await assert.rejects(w.service.reportTokenResult("t", grant.callId, { outcome: "done" }), bad);
  await assert.rejects(w.service.reportTokenResult("t", grant.callId, { outcome: "failed", httpStatus: 42 }), bad);
  await assert.rejects(w.service.reportTokenResult("t", grant.callId, { outcome: "failed", httpStatus: "403" }), bad);
  assert.equal(w.calls.get(grant.callId)!.outcome, null);
});

test("a held request becomes a pending approval with the body as it was sent", async () => {
  const w = await world();
  const bodyText = '{"phone":"139","note":"换号"}';
  const grant = await w.ask({ bodySha256: sha(bodyText) });
  const out: any = await w.service.reportTokenResult("t", grant.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText,
  });
  assert.equal(out.decision, "require_approval");
  assert.equal(out.request.status, "pending");
  assert.equal(out.request.params.request, "PATCH /customers/C001?notify=1");
  assert.deepEqual(JSON.parse(out.request.params.body), { phone: "139", note: "换号" });
  assert.equal(out.request.reason, "客户来电要求更换");

  const row = w.rows.get(out.request.id)!;
  assert.equal(row.action_id, "act");
  assert.equal(row.requester_user_id, "u-req");
  assert.equal(row.agent_actor_id, "a-agent");
  assert.equal(row.session_id, SESSION);
  assert.equal(row.api_request!.bodyText, bodyText);
  assert.equal(w.calls.get(grant.callId)!.outcome, "approval_required");
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].wake, false);
});

test("a held request without a body is kept without one", async () => {
  const w = await world();
  const grant = await w.ask({ method: "DELETE", path: "/customers/C001", bodySha256: sha("") });
  const out: any = await w.service.reportTokenResult("t", grant.callId, { outcome: "approval_required", httpStatus: 403 });
  assert.equal(out.request.params.request, "DELETE /customers/C001");
  assert.equal("body" in out.request.params, false);
  assert.equal(w.rows.get(out.request.id)!.api_request!.bodyText, "");
});

test("the body shown to the approver has to be the one the token was signed for", async () => {
  const w = await world();
  const grant = await w.ask({ bodySha256: sha('{"phone":"139"}') });
  await assert.rejects(
    w.service.reportTokenResult("t", grant.callId, { outcome: "approval_required", httpStatus: 403, bodyText: '{"phone":"138"}' }),
    is(400, "validation_failed"),
  );
  assert.equal(w.rows.size, 0);
  // Refused before it was recorded, so the right body can still be reported.
  const out: any = await w.service.reportTokenResult("t", grant.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText: '{"phone":"139"}',
  });
  assert.equal(out.decision, "require_approval");
});

test("nothing waits for an approval nobody can give", async () => {
  const w = await world({ approver: false });
  const grant = await w.ask();
  await assert.rejects(
    w.service.reportTokenResult("t", grant.callId, { outcome: "approval_required", httpStatus: 403, bodyText: '{"phone":"139"}' }),
    is(409, "no_eligible_approver"),
  );
  assert.equal(w.rows.size, 0);
});

// ── after an approval ───────────────────────────────────────────────────────

test("approving a held request leaves it for the agent and wakes the agent", async () => {
  const w = await world();
  const id = await w.approved();
  const row = w.rows.get(id)!;
  assert.equal(row.status, "approved");
  assert.equal(row.decided_by_user_id, "u-lead");
  const last = w.events.at(-1)!;
  assert.equal(last.wake, true);
  assert.equal(last.status, "approved");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.acked, [id]);
});

test("the agent takes an approved request once, with a token that names the approver", async () => {
  const w = await world();
  const bodyText = '{"phone":"139"}';
  const id = await w.approved(bodyText);
  w.at(new Date(NOW.getTime() + 3_600_000));

  const grant = await w.service.takeApprovedToken("t", id);
  assert.deepEqual(grant.request, { method: "PATCH", path: "/customers/C001?notify=1", bodyText });
  assert.equal(grant.baseUrl, "https://crm.example.com");
  const { payload } = await w.verify(grant.token);
  assert.equal(payload.jti, grant.callId);
  assert.equal(payload.requester, "li@example.com");
  assert.equal(payload.approver, "chen@example.com");
  assert.equal(payload.method, "PATCH");
  assert.equal(payload.path, "/customers/C001?notify=1");
  assert.equal(payload.body_sha256, sha(bodyText));

  assert.equal(w.rows.get(id)!.status, "executing");
  const call = w.calls.get(grant.callId)!;
  assert.equal(call.request_id, id);
  assert.equal(call.approver_user_id, "u-lead");

  await assert.rejects(w.service.takeApprovedToken("t", id), is(409, "approval_not_approved"));
});

test("only the agent that submitted a request may take it", async () => {
  const w = await world();
  const id = await w.approved();
  const gone = is(404, "not_found");
  w.as(OTHER_AGENT);
  await assert.rejects(w.service.takeApprovedToken("t", id), gone);
  w.as(LEAD);
  await assert.rejects(w.service.takeApprovedToken("t", id), gone);
  w.as(AGENT);
  await assert.rejects(w.service.takeApprovedToken("t", "not-a-uuid"), gone);
  assert.equal(w.rows.get(id)!.status, "approved");
});

test("a request that is not approved cannot be taken", async () => {
  const w = await world();
  const grant = await w.ask();
  const held: any = await w.service.reportTokenResult("t", grant.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText: '{"phone":"139"}',
  });
  await assert.rejects(w.service.takeApprovedToken("t", held.request.id), is(409, "approval_not_approved"));
  assert.equal(w.rows.get(held.request.id)!.status, "pending");
});

test("an approval that was never used expires", async () => {
  const w = await world();
  const id = await w.approved();
  w.at(new Date(NOW.getTime() + 25 * 3_600_000));
  await assert.rejects(w.service.takeApprovedToken("t", id), is(409, "approval_expired"));
  assert.equal(w.rows.get(id)!.status, "expired");
  assert.equal(w.calls.size, 1, "no second token was signed");
});

test("a connection that changed after the approval makes the request stale", async () => {
  const w = await world();
  const id = await w.approved();
  w.builtin.version = 2;
  await assert.rejects(w.service.takeApprovedToken("t", id), is(409, "approval_stale"));
  assert.equal(w.rows.get(id)!.status, "stale");
  assert.equal(w.calls.size, 1, "no second token was signed");
});

test("an approver without a verified email ends the request without sending", async () => {
  const w = await world({ emails: { "u-lead": null } });
  const id = await w.approved();
  await assert.rejects(w.service.takeApprovedToken("t", id), is(409, "approver_email_missing"));
  const row = w.rows.get(id)!;
  assert.equal(row.status, "failed");
  assert.equal(row.result_summary!.reason, "approver_email_missing");
});

for (const [outcome, httpStatus, status, reason] of [
  ["succeeded", 200, "succeeded", "ok"],
  ["failed", 422, "failed", "rejected_by_business_system"],
  ["failed", null, "failed", "not_sent"],
  ["unknown", 502, "unknown", "business_system_error"],
  ["unknown", null, "unknown", "no_response"],
  ["approval_required", 403, "failed", "approval_required_again"],
] as const) {
  test(`an approved run reported as ${outcome} (${httpStatus}) ends the request as ${status}`, async () => {
    const w = await world();
    const id = await w.approved();
    const grant = await w.service.takeApprovedToken("t", id);
    const before = w.events.length;
    const out: any = await w.service.reportTokenResult("t", grant.callId, { outcome, httpStatus });
    assert.equal(out.recorded, true);
    assert.equal(out.request.status, status);
    assert.equal("decision" in out, false, "no second approval request");
    const row = w.rows.get(id)!;
    assert.equal(row.status, status);
    assert.deepEqual(row.result_summary, { status, httpStatus, reason, callId: grant.callId });
    assert.equal(w.rows.size, 1);
    // The agent has the answer already: the card is updated, the agent is not woken.
    assert.equal(w.events.length, before + 1);
    assert.equal(w.events.at(-1)!.wake, false);
    await new Promise((r) => setImmediate(r));
    assert.equal(w.acked.filter((x) => x === id).length, 2);
  });
}
