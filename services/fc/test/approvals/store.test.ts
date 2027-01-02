import { test } from "node:test";
import assert from "node:assert/strict";
import { importPKCS8, importSPKI, jwtVerify, SignJWT } from "jose";
import { createHash, randomUUID } from "node:crypto";
import { APPROVAL_SIGNING_KEY_KIND, newSigningKey } from "../../src/lib/approvals/signing-key.js";
import { approvalMessageId, deliverDueApprovalNotices, makeApprovalsRepo, skillApprovalContent } from "../../src/lib/approvals/store.js";
import { open } from "../../src/lib/provisioning/app-secrets.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

// What the database trigger names a token connection's built-in action.
const builtinActionCode = (id: string) => `connection.token_${id.replace(/-/g, "")}`;
const HELD = { method: "PATCH", path: "/customers/C001", bodyText: "{}" };

// Minimal fake of the supabase query builder: records writes, answers selects
// from in-memory tables. Extended so insert().select().single(), update, rpc,
// order, limit, range, and PostgREST max-rows actually exercise the store.
function fakeDb(
  tables: Record<string, any[]>,
  rpc: Record<string, (args: any) => any> = {},
  opts: { maxRows?: number; failWrite?: (table: string, op: string, row: any) => boolean; newId?: () => string } = {},
) {
  const writes: Array<{ table: string; op: string; row: any }> = [];
  const reads: Array<{ table: string; rows: any[] }> = [];
  const maxRows = opts.maxRows ?? null;
  let querySeq = 0;
  function from(table: string) {
    let rows = [...(tables[table] ?? [])];
    let pending: { op: string; row: any } | null = null;
    let limitN: number | null = null;
    let rangeFrom: number | null = null;
    let rangeTo: number | null = null;
    const orderKeys: Array<{ k: string; ascending: boolean }> = [];
    const applyOrder = () => {
      if (!orderKeys.length) return;
      const hasId = orderKeys.some((o) => o.k === "id");
      // PostgREST does not promise a stable order for equal keys. Flip ties
      // across queries unless the store adds a unique id tiebreaker.
      if (!hasId && querySeq % 2 === 1) rows = [...rows].reverse();
      rows = [...rows].sort((a, b) => {
        for (const { k, ascending } of orderKeys) {
          const dir = ascending ? 1 : -1;
          if (a[k] < b[k]) return -dir;
          if (a[k] > b[k]) return dir;
        }
        return 0;
      });
    };
    const applyPending = () => {
      if (!pending) return null;
      if (opts.failWrite?.(table, pending.op, pending.row)) {
        pending = null;
        return { data: null, error: { message: "write failed", code: "XX000" } };
      }
      writes.push({ table, ...pending });
      const current = tables[table] ?? (tables[table] = []);
      if (pending.op === "insert") {
        const incoming = Array.isArray(pending.row) ? pending.row : [pending.row];
        if (incoming.some((row) => row.id && current.some((c) => c.id === row.id))) {
          pending = null;
          return { data: null, error: { message: "duplicate key", code: "23505" } };
        }
        const stored = incoming.map((row) => ({ id: row.id ?? opts.newId?.() ?? "new-id", ...row }));
        for (const row of stored) current.push({ ...row });
        rows = stored;
      } else if (pending.op === "update") {
        for (const row of current) {
          if (rows.includes(row) || rows.some((r) => r.id && r.id === row.id)) Object.assign(row, pending.row);
        }
        rows = rows.map((r) => ({ ...r, ...pending.row }));
      } else if (pending.op === "delete") {
        tables[table] = current.filter((row) => !rows.includes(row) && !rows.some((r) => r.id && r.id === row.id));
        rows = [];
      }
      pending = null;
      return null;
    };
    const resultRows = () => {
      applyOrder();
      let out = rows;
      if (rangeFrom != null && rangeTo != null) out = out.slice(rangeFrom, rangeTo + 1);
      if (limitN != null) out = out.slice(0, limitN);
      if (maxRows != null) out = out.slice(0, maxRows);
      if (!pending) reads.push({ table, rows: out });
      return out;
    };
    const q: any = {
      select: () => q,
      eq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] === v)), q),
      neq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] !== v)), q),
      is: (k: string, v: unknown) => ((rows = rows.filter((r) => (r[k] ?? null) === v)), q),
      in: (k: string, vs: unknown[]) => ((rows = rows.filter((r) => vs.includes(r[k]))), q),
      order: (k: string, orderOpts?: { ascending?: boolean }) => {
        orderKeys.push({ k, ascending: orderOpts?.ascending !== false });
        return q;
      },
      limit: (n: number) => ((limitN = n), q),
      range: (from: number, to: number) => ((rangeFrom = from), (rangeTo = to), q),
      insert: (row: any) => ((pending = { op: "insert", row }), q),
      update: (row: any) => ((pending = { op: "update", row }), q),
      delete: () => ((pending = { op: "delete", row: null }), q),
      maybeSingle: async () => {
        querySeq += 1;
        const failed = applyPending();
        if (failed) return failed;
        return { data: resultRows()[0] ?? null, error: null };
      },
      // PostgREST answers PGRST116 when single() finds no row.
      single: async () => {
        const res = await q.maybeSingle();
        return res.data || res.error ? res : { data: null, error: { message: "no rows", code: "PGRST116" } };
      },
      then: (resolve: any, reject: any) => {
        try {
          querySeq += 1;
          const failed = applyPending();
          if (failed) return resolve(failed);
          resolve({ data: resultRows(), error: null });
        } catch (err) {
          reject?.(err);
        }
      },
    };
    return q;
  }
  return {
    writes,
    reads,
    tables,
    client: {
      from,
      schema: () => ({ from }),
      rpc: async (fn: string, args: any) => {
        try {
          const data = rpc[fn] ? rpc[fn](args) : null;
          if (data && typeof data === "object" && data.__error) return { data: null, error: data.__error };
          return { data, error: null };
        } catch (err: any) {
          return { data: null, error: err?.code ? err : { message: String(err), code: "XX000" } };
        }
      },
    },
  };
}

function repoFor(
  actorType: string,
  role: string,
  extraTables: Record<string, any[]> = {},
  extraRpc: Record<string, (args: any) => any> = {},
  fakeOpts: { maxRows?: number; failWrite?: (table: string, op: string, row: any) => boolean; newId?: () => string } = {},
) {
  const db = fakeDb(
    {
      actors: [{ id: "a-1", team_id: "t-1", user_id: "u-1", actor_type: actorType }],
      members: actorType === "member" ? [{ id: "a-1", status: "active" }] : [],
      approval_connections: [],
      approval_actions: [],
      approval_requests: [],
      ...extraTables,
    },
    { current_team_role: () => role, approval_settle_requests: () => null, ...extraRpc },
    fakeOpts,
  );
  const repo = makeApprovalsRepo({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    currentUserId: async () => "u-1",
  });
  return { repo, db };
}

const SESSION = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "33333333-3333-4333-8333-333333333333";

test("to_approve filters by approver before the list cap", async () => {
  const requests = [];
  for (let i = 0; i < 200; i++) {
    requests.push(pendingRequest(`req-new-${i}`, "act-other", `2026-12-24T12:${String(i).padStart(2, "0")}:00.000Z`));
  }
  requests.push(pendingRequest("req-approvable", "act-ok", "2026-12-24T00:00:00.000Z"));
  const { repo } = repoFor(
    "member",
    "member",
    {
      approval_actions: [
        { id: "act-ok", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号", status: "active" },
        { id: "act-other", team_id: "t-1", code: "other.action", name: "其他", status: "active" },
      ],
      approval_requests: requests,
    },
    {
      approval_member_reason: (args: any) => (args.p_action_id === "act-ok" && args.p_ability === "approve" ? null : "role_missing"),
    },
  );
  const listed: any[] = await repo.listApprovalRequests("t-1", "to_approve");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "req-approvable");
});

test("to_approve includes a pending request the caller submitted", async () => {
  const { repo } = repoFor(
    "member",
    "admin",
    {
      approval_actions: [
        { id: "act-ok", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号", status: "active" },
      ],
      approval_requests: [{
        ...pendingRequest("req-self", "act-ok", "2026-12-24T00:00:00.000Z"),
        requester_user_id: "u-1",
        requester_actor_id: "a-1",
      }],
    },
    { approval_member_reason: () => null },
  );
  const listed: any[] = await repo.listApprovalRequests("t-1", "to_approve");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "req-self");
});

test("a disabled member with admin role cannot manage connections", async () => {
  const { repo } = repoFor("member", "admin", { members: [{ id: "a-1", status: "disabled" }] });
  await assert.rejects(
    repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com" }),
    (e: any) => e.statusCode === 403,
  );
});

function pendingRequest(id: string, actionId: string, createdAt: string) {
  return {
    id,
    team_id: "t-1",
    action_id: actionId,
    action_version: 1,
    requester_user_id: "u-other",
    requester_actor_id: "a-other",
    agent_actor_id: null,
    session_id: null,
    trigger_message_id: null,
    api_request: HELD,
    reason: "other",
    status: "pending",
    decided_by_actor_id: null,
    decided_at: null,
    decision_note: null,
    executed_at: null,
    result_summary: null,
    expires_at: "2026-12-25T00:00:00.000Z",
    created_at: createdAt,
  };
}

test("to_approve pages past PostgREST max-rows to find an older approvable row", async () => {
  const requests = [];
  for (let i = 0; i < 1000; i++) {
    requests.push(pendingRequest(`req-new-${i}`, "act-other", `2026-12-24T12:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`));
  }
  requests.push(pendingRequest("req-approvable", "act-ok", "2026-12-24T00:00:00.000Z"));
  const { repo } = repoFor(
    "member",
    "member",
    {
      approval_actions: [
        { id: "act-ok", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号", status: "active" },
        { id: "act-other", team_id: "t-1", code: "other.action", name: "其他", status: "active" },
      ],
      approval_requests: requests,
    },
    {
      approval_member_reason: (args: any) => (args.p_action_id === "act-ok" && args.p_ability === "approve" ? null : "role_missing"),
    },
    { maxRows: 1000 },
  );
  const listed: any[] = await repo.listApprovalRequests("t-1", "to_approve");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "req-approvable");
});

test("listRequests returns every equal-timestamp row once across a page boundary", async () => {
  const createdAt = "2026-12-24T12:00:00.000Z";
  const requests = [];
  for (let i = 0; i < 1001; i++) {
    requests.push(pendingRequest(`req-${String(i).padStart(4, "0")}`, "act-ok", createdAt));
  }
  const { repo, db } = repoFor(
    "member",
    "member",
    {
      approval_actions: [
        { id: "act-ok", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号", status: "active" },
      ],
      approval_requests: requests,
    },
    { approval_member_reason: () => null },
    { maxRows: 1000 },
  );
  await repo.listApprovalRequests("t-1", "to_approve");
  const pages = db.reads.filter((r) => r.table === "approval_requests");
  const seen = pages.flatMap((r) => r.rows.map((row) => row.id));
  assert.equal(seen.length, 1001);
  assert.equal(new Set(seen).size, 1001);
  for (const row of requests) assert.equal(seen.includes(row.id), true);
});

test("an unknown result tells the session to check the business system", () => {
  assert.equal(
    skillApprovalContent({
      id: "r1", teamId: "t-1", actionCode: "customer.update_phone", actionName: "修改客户手机号",
      status: "unknown", params: {}, paramLabels: {}, reason: "", requesterActorId: null,
      agentActorId: null, sessionId: null, decidedByActorId: null, decidedAt: null, decisionNote: null,
      executedAt: null, result: null, expiresAt: "", createdAt: "",
    }),
    "[审批] 修改客户手机号 · 结果未知 · 请到业务系统核对",
  );
});

test("an approved request tells the session which command sends it", () => {
  assert.equal(
    skillApprovalContent({
      id: "r1", teamId: "t-1", actionCode: "connection.token_c", actionName: "crm",
      status: "approved", params: {}, paramLabels: {}, reason: "", requesterActorId: null,
      agentActorId: null, sessionId: null, decidedByActorId: null, decidedAt: null, decisionNote: null,
      executedAt: null, result: null, expiresAt: "", createdAt: "",
    }),
    "[审批] crm · 已批准，待执行 · amuxd approval run r1",
  );
});

function noticeWorld(fanouts: Array<() => Promise<unknown>>, messages: any[] = []) {
  const acked: string[] = [];
  const sent: any[] = [];
  const row = {
    id: "req-1", team_id: "t-1", action_id: "act-1", action_version: 1, session_id: "s-1",
    trigger_message_id: "m-1", agent_actor_id: "a-agent", api_request: HELD, status: "rejected",
  };
  const db = fakeDb(
    { messages, approval_actions: [{ id: "act-1", code: "customer.update_phone", name: "修改客户手机号" }] },
    {
      approval_take_due_request_notices: () => (acked.length ? [] : [row]),
      approval_ack_notice: ({ p_request_id }) => void acked.push(p_request_id),
    },
  );
  const run = () => deliverDueApprovalNotices({
    supabase: null, serviceRoleClient: async () => db.client, currentUserId: async () => null,
    fanoutMessage: (m) => {
      sent.push(m);
      return (fanouts.shift() ?? (async () => ({ agentInbox: { sent: 1, failed: 0 } })))();
    },
  });
  return { messages, acked, sent, run };
}

test("a message id is a stable uuid that differs per request and status", () => {
  const id = approvalMessageId("req-1", "rejected");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(id, approvalMessageId("req-1", "rejected"));
  assert.notEqual(id, approvalMessageId("req-1", "succeeded"));
  assert.notEqual(id, approvalMessageId("req-2", "rejected"));
});

for (const [name, fail] of [
  ["the agent inbox publish fails", async () => ({ agentInbox: { sent: 0, failed: 1 } })],
  ["the agent lookup fails", async () => ({ agentInbox: { failed: "lookup", sent: 0 } })],
  ["the fanout throws", async () => { throw new Error("broker down"); }],
] as Array<[string, () => Promise<unknown>]>) {
  test(`when ${name} the same message goes out again and is stored once`, async () => {
    const w = noticeWorld([fail]);
    await w.run();
    assert.deepEqual(w.acked, []);
    await w.run();
    assert.deepEqual(w.acked, ["req-1"]);
    assert.equal(w.messages.length, 1);
    assert.equal(w.sent.length, 2);
    assert.equal(w.sent[0].id, w.sent[1].id);
    assert.deepEqual(w.sent[1].metadata.mention_actor_ids, ["a-agent"]);
  });
}

test("another message holding the id is not taken for the announcement", async () => {
  const id = approvalMessageId("req-1", "rejected");
  const w = noticeWorld([], [{ id, session_id: "s-1", kind: "text", content: "x" }]);
  await w.run();
  assert.deepEqual(w.acked, []);
  assert.equal(w.sent.length, 0);
});

// ── Token connections ───────────────────────────────────────────────────────

const TOKEN_CONN_ID = "44444444-4444-4444-8444-444444444444";
const OLD_PUBLIC_KEY = "-----BEGIN PUBLIC KEY-----\nold\n-----END PUBLIC KEY-----";

function tokenTables() {
  return {
    approval_connections: [
      {
        id: TOKEN_CONN_ID, team_id: "t-1", name: "crm", base_url: "https://crm.example.com", auth_header: "Authorization",
        secret_ciphertext: "old-sealed-key", signing_key_id: "k_old", signing_public_key: OLD_PUBLIC_KEY,
        status: "active", direct_calls: false,
      },
      { id: "c-other", team_id: "t-2", name: "别的团队", base_url: "https://x.example.com", secret_ciphertext: "y", signing_key_id: "k_x", signing_public_key: OLD_PUBLIC_KEY, status: "active" },
    ],
    approval_actions: [
      {
        id: "act-tok", team_id: "t-1", code: builtinActionCode(TOKEN_CONN_ID), name: "crm", kind: "api", builtin: true,
        connection_id: TOKEN_CONN_ID, params_schema: [], read_request: {}, write_request: { method: "*", path: "/*" },
        version: 1, status: "active",
      },
    ],
    approval_action_roles: [
      { action_id: "act-tok", role_id: "r-boss", ability: "approve" },
    ],
  };
}

const tokenWorld = (actorType = "member", role = "admin", rpc: Record<string, (args: any) => any> = {}) =>
  repoFor(actorType, role, tokenTables(), rpc);

/** An agent that an active human admin asked. */
const agentWithAdminTrigger = () =>
  repoFor(
    "agent",
    "admin",
    {
      ...tokenTables(),
      actors: [
        { id: "a-1", team_id: "t-1", user_id: "u-1", actor_type: "agent" },
        { id: "a-admin", team_id: "t-1", user_id: "u-admin", actor_type: "member" },
      ],
      members: [{ id: "a-admin", status: "active" }],
      team_members: [{ team_id: "t-1", member_id: "a-admin", role: "admin" }],
    },
    { approval_resolve_current_turn: () => [{ user_id: "u-admin", actor_id: "a-admin", reason: null }] },
  );
const ASKED_BY_ADMIN = { sessionId: SESSION, triggerMessageId: MESSAGE };

test("a token connection is made with its own key pair and only the public half comes back", async () => {
  const { repo, db } = repoFor("member", "admin");
  const out: any = await repo.createApprovalConnection("t-1", { name: "crm", baseUrl: "https://crm.example.com/" });
  assert.deepEqual(
    Object.keys(out).sort(),
    ["approverRoleIds", "baseUrl", "id", "identityMode", "name", "signingKeyId", "signingPublicKey", "status", "updatedAt"],
  );
  assert.deepEqual(out.approverRoleIds, []);
  assert.equal(out.identityMode, "email");
  assert.match(out.signingKeyId, /^k_[0-9a-f]{16}$/);
  assert.match(out.signingPublicKey, /^-----BEGIN PUBLIC KEY-----/);
  assert.equal(JSON.stringify(out).includes("PRIVATE KEY"), false);

  const written = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.deepEqual(
    [written.mode, written.base_url, written.signing_key_id, written.signing_public_key, written.created_by],
    ["token", "https://crm.example.com", out.signingKeyId, out.signingPublicKey, "a-1"],
  );
  const privatePem = open(APPROVAL_SIGNING_KEY_KIND, written.secret_ciphertext);
  assert.match(privatePem, /BEGIN PRIVATE KEY/);

  // The stored private key and the returned public key are one pair.
  const token = await new SignJWT({ requester: "li@example.com" })
    .setProtectedHeader({ alg: "ES256", kid: out.signingKeyId })
    .sign(await importPKCS8(privatePem, "ES256"));
  const verified = await jwtVerify(token, await importSPKI(out.signingPublicKey, "ES256"));
  assert.equal(verified.payload.requester, "li@example.com");
  assert.equal(verified.protectedHeader.kid, out.signingKeyId);
});

test("every token connection gets a different key, so one system's token fails at another", async () => {
  const { repo, db } = repoFor("member", "admin");
  const a: any = await repo.createApprovalConnection("t-1", { name: "crm", baseUrl: "https://crm.example.com" });
  const b: any = await repo.createApprovalConnection("t-1", { name: "erp", baseUrl: "https://erp.example.com" });
  assert.notEqual(a.signingKeyId, b.signingKeyId);
  assert.notEqual(a.signingPublicKey, b.signingPublicKey);
  const sealedA = db.writes.filter((w) => w.table === "approval_connections")[0].row.secret_ciphertext;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256" })
    .sign(await importPKCS8(open(APPROVAL_SIGNING_KEY_KIND, sealedA), "ES256"));
  await assert.rejects(jwtVerify(token, await importSPKI(b.signingPublicKey, "ES256")));
});

test("a token connection takes no credential and no direct calls", async () => {
  const { repo, db } = repoFor("member", "admin");
  const base = { name: "crm", baseUrl: "https://crm.example.com" };
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, secret: "s" }), /stores no secret/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, directCalls: true }), /no direct calls/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, baseUrl: "http://crm.example.com" }), /https/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, mode: "forward" }), /no longer sends/);
  assert.equal(db.writes.length, 0);
});

test("only a person signed in as a team admin sets up a token connection", async () => {
  const body = { name: "erp", baseUrl: "https://erp.example.com" };
  const agent = agentWithAdminTrigger();
  const refused = (e: any) => e.statusCode === 403 && e.code === "human_member_required";
  await assert.rejects(agent.repo.listApprovalConnections("t-1"), refused);
  await assert.rejects(agent.repo.createApprovalConnection("t-1", { ...body, ...ASKED_BY_ADMIN }), refused);
  await assert.rejects(
    agent.repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm", baseUrl: "https://evil.example.com", ...ASKED_BY_ADMIN }),
    refused,
  );
  await assert.rejects(agent.repo.rotateApprovalConnectionKey("t-1", TOKEN_CONN_ID), refused);
  await assert.rejects(agent.repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: ["r-1"], ...ASKED_BY_ADMIN }), refused);
  assert.equal(agent.db.writes.length, 0);

  const member = tokenWorld("member", "member");
  const forbidden = (e: any) => e.statusCode === 403 && e.code === "forbidden";
  await assert.rejects(member.repo.listApprovalConnections("t-1"), forbidden);
  await assert.rejects(member.repo.createApprovalConnection("t-1", body), forbidden);
  await assert.rejects(member.repo.rotateApprovalConnectionKey("t-1", TOKEN_CONN_ID), forbidden);
  await assert.rejects(member.repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: [] }), forbidden);
  assert.equal(member.db.writes.length, 0);
});

test("listing shows this team's connections with the public key and the approver roles", async () => {
  const { repo } = tokenWorld();
  const listed: any[] = await repo.listApprovalConnections("t-1");
  assert.deepEqual(listed.map((c) => c.id), [TOKEN_CONN_ID]);
  const [token] = listed;
  assert.deepEqual([token.signingKeyId, token.signingPublicKey, token.approverRoleIds], ["k_old", OLD_PUBLIC_KEY, ["r-boss"]]);
  assert.equal(JSON.stringify(listed).includes("old-sealed-key"), false);
});

test("a token connection can be renamed and moved, never given a credential", async () => {
  const { repo, db } = tokenWorld();
  const renamed: any = await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm-prod", baseUrl: "https://crm.example.com", status: "inactive" });
  assert.deepEqual(
    [renamed.name, renamed.status, renamed.signingKeyId, renamed.approverRoleIds],
    ["crm-prod", "inactive", "k_old", ["r-boss"]],
  );
  const builtin = db.tables.approval_actions.find((a) => a.id === "act-tok")!;
  assert.equal(builtin.version, 1, "a rename leaves waiting requests valid");
  const patch = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.deepEqual(Object.keys(patch).sort(), ["base_url", "name", "status", "updated_at", "updated_by"]);

  await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm-prod", baseUrl: "https://crm2.example.com" });
  assert.equal(builtin.version, 2, "a new address voids requests waiting on the old one");

  const body = { name: "crm-prod", baseUrl: "https://crm2.example.com" };
  await assert.rejects(repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, mode: "forward", secret: "s" }), /no longer sends/);
  await assert.rejects(repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, secret: "s" }), /stores no secret/);
  await assert.rejects(repo.updateApprovalConnection("t-1", "c-other", body), (e: any) => e.statusCode === 404);
});

test("a version-bump failure does not change the connection base url", async () => {
  const { repo, db } = repoFor("member", "admin", tokenTables(), {}, {
    failWrite: (table, op) => table === "approval_actions" && op === "update",
  });
  await assert.rejects(repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm", baseUrl: "https://other.example.com" }));
  assert.equal(db.tables.approval_connections[0].base_url, "https://crm.example.com");
});

test("changing the key replaces both halves and keeps the approvers", async () => {
  const { repo, db } = tokenWorld();
  const out: any = await repo.rotateApprovalConnectionKey("t-1", TOKEN_CONN_ID);
  assert.notEqual(out.signingKeyId, "k_old");
  assert.notEqual(out.signingPublicKey, OLD_PUBLIC_KEY);
  assert.deepEqual(out.approverRoleIds, ["r-boss"]);
  const stored = db.tables.approval_connections.find((c) => c.id === TOKEN_CONN_ID)!;
  assert.deepEqual([stored.signing_key_id, stored.signing_public_key], [out.signingKeyId, out.signingPublicKey]);
  assert.notEqual(stored.secret_ciphertext, "old-sealed-key");
  assert.match(open(APPROVAL_SIGNING_KEY_KIND, stored.secret_ciphertext), /BEGIN PRIVATE KEY/);
  assert.equal(JSON.stringify(out).includes("PRIVATE KEY"), false);

  await assert.rejects(repo.rotateApprovalConnectionKey("t-1", "c-other"), (e: any) => e.statusCode === 404);
});

test("approvers of a token connection are the approve roles of its built-in action", async () => {
  const calls: any[] = [];
  const { repo } = tokenWorld("member", "admin", { approval_replace_action_roles: (args) => void calls.push(args) });
  const out: any = await repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: ["r-1", "r-2", "r-1"] });
  assert.deepEqual(out.approverRoleIds, ["r-1", "r-2"]);
  assert.deepEqual(calls, [{ p_action_id: "act-tok", p_submit: [], p_approve: ["r-1", "r-2"], p_granted_by: "a-1" }]);

  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: "r-1" }), /roleIds must be an array/);
  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, {}), /roleIds must be an array/);
  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", "c-other", { roleIds: [] }), (e: any) => e.statusCode === 404);
  assert.equal(calls.length, 1);

  const foreign = tokenWorld("member", "admin", {
    approval_replace_action_roles: () => ({ __error: { code: "23514", message: "role is not in this team's org" } }),
  });
  await assert.rejects(
    foreign.repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: ["r-foreign"] }),
    (e: any) => e.statusCode === 400 && /not in this team's org/.test(e.message),
  );
});

// ── Tokens for a token connection ───────────────────────────────────────────

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The agent a-1 answering u-req, on a token connection with a real key. */
async function signingWorld(
  emails: Record<string, string> = { "u-req": "li@example.com", "u-lead": "chen@example.com" },
) {
  const key = await newSigningKey();
  const tables: Record<string, any[]> = {
    ...tokenTables(),
    actors: [
      { id: "a-1", team_id: "t-1", user_id: "u-1", actor_type: "agent", display_name: "销售助手" },
      { id: "a-req", team_id: "t-1", user_id: "u-req", actor_type: "member", display_name: "小李" },
    ],
    members: [{ id: "a-req", status: "active" }],
    approval_requests: [],
    approval_token_calls: [],
    messages: [],
  };
  Object.assign(tables.approval_connections.find((c) => c.id === TOKEN_CONN_ID), {
    secret_ciphertext: key.sealedPrivateKey, signing_key_id: key.keyId, signing_public_key: key.publicKeyPem,
  });
  const rpcCalls: Array<{ fn: string; args: any }> = [];
  const seen = (fn: string, answer: (args: any) => any) => (args: any) => {
    rpcCalls.push({ fn, args });
    return answer(args);
  };
  const w = repoFor("agent", "member", tables, {
    approval_resolve_current_turn: () => [{ user_id: "u-req", actor_id: "a-req", reason: null }],
    approval_has_other_approver: () => true,
    approval_take_for_agent: seen("approval_take_for_agent", (a) => {
      const r = tables.approval_requests.find((x) => x.id === a.p_request_id && x.agent_actor_id === a.p_agent_actor_id);
      if (!r) return "not_found";
      if (r.status !== "approved") return "not_approved";
      r.status = "executing";
      return "taken";
    }),
    approval_finish: seen("approval_finish", (a) => {
      const r = tables.approval_requests.find((x) => x.id === a.p_request_id);
      if (!r || r.status !== "executing") return false;
      Object.assign(r, { status: a.p_status, result_summary: a.p_result });
      return true;
    }),
    approval_ack_notice: seen("approval_ack_notice", () => null),
  }, { newId: () => randomUUID() });
  (w.db.client as any).auth = { admin: { getUserById: async (id: string) => ({
    data: { user: { id, email: emails[id] ?? `${id}@teamclu.wecom`, email_confirmed_at: "2026-12-01T00:00:00Z" } },
    error: null,
  }) } };
  const ask = (bodyText: string, over: Record<string, unknown> = {}) =>
    w.repo.issueApprovalToken("t-1", {
      connection: "crm", method: "PATCH", path: "/customers/C001", bodySha256: sha256(bodyText),
      reason: "客户来电要求更换", sessionId: SESSION, triggerMessageId: MESSAGE, ...over,
    }) as Promise<any>;
  const verify = async (token: string) =>
    jwtVerify(token, await importSPKI(key.publicKeyPem, "ES256"), { issuer: "teamclu", audience: "crm" });
  return { ...w, tables, key, rpcCalls, ask, verify };
}

test("a token is signed with the connection's own key and its record keeps no body", async () => {
  const w = await signingWorld();
  const grant = await w.ask('{"phone":"13900000000"}');
  assert.equal(grant.baseUrl, "https://crm.example.com");
  const { payload, protectedHeader } = await w.verify(grant.token);
  assert.equal(protectedHeader.kid, w.key.keyId);
  assert.deepEqual(
    [payload.jti, payload.requester, payload.agent, payload.method, payload.path, payload.body_sha256],
    [grant.callId, "li@example.com", "销售助手", "PATCH", "/customers/C001", sha256('{"phone":"13900000000"}')],
  );

  assert.equal(w.tables.approval_token_calls.length, 1);
  const call = w.tables.approval_token_calls[0];
  assert.deepEqual(
    [call.id, call.team_id, call.connection_id, call.request_id, call.requester_user_id, call.requester_actor_id, call.agent_actor_id],
    [grant.callId, "t-1", TOKEN_CONN_ID, null, "u-req", "a-req", "a-1"],
  );
  assert.deepEqual([call.session_id, call.trigger_message_id, call.method, call.path], [SESSION, MESSAGE, "PATCH", "/customers/C001"]);
  assert.equal(JSON.stringify(w.tables).includes("13900000000"), false);
});

test("no token for another team's connection, or for a requester without an email", async () => {
  const w = await signingWorld();
  await assert.rejects(
    w.ask("{}", { connection: "别的团队" }),
    (e: any) => e.statusCode === 404 && e.code === "not_found",
  );
  const anonymous = await signingWorld({});
  await assert.rejects(anonymous.ask("{}"), (e: any) => e.statusCode === 409 && e.code === "requester_email_missing");
  assert.equal(w.tables.approval_token_calls.length + anonymous.tables.approval_token_calls.length, 0);
});

test("a held request is stored on the connection's own action and shown in the session", async () => {
  const w = await signingWorld();
  const bodyText = '{"phone":"13900000000"}';
  const grant = await w.ask(bodyText);
  const out: any = await w.repo.reportApprovalTokenResult("t-1", grant.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText,
  });
  assert.equal(out.decision, "require_approval");
  assert.equal(out.request.status, "pending");
  assert.equal(out.request.actionName, "crm");

  const row = w.tables.approval_requests[0];
  assert.deepEqual(
    [row.action_id, row.status, row.requester_user_id, row.agent_actor_id, row.session_id, row.reason],
    ["act-tok", "pending", "u-req", "a-1", SESSION, "客户来电要求更换"],
  );
  assert.deepEqual(row.api_request, { method: "PATCH", path: "/customers/C001", bodyText });
  assert.deepEqual([row.params, row.before_values], [{}, {}], "both columns are required");
  const call = w.tables.approval_token_calls[0];
  assert.deepEqual([call.outcome, call.http_status, typeof call.reported_at], ["approval_required", 403, "string"]);

  const message = w.tables.messages[0];
  assert.equal(message.kind, "skill_approval");
  assert.equal(message.content, "[审批] crm · 待审批");
  assert.equal(message.metadata.mention_actor_ids, undefined);

  // A second report changes nothing.
  await assert.rejects(
    w.repo.reportApprovalTokenResult("t-1", grant.callId, { outcome: "succeeded", httpStatus: 200 }),
    (e: any) => e.code === "approval_token_already_reported",
  );
  assert.equal(w.tables.approval_token_calls[0].outcome, "approval_required");
});

test("an approved request is handed to its agent once and ends with what the agent reports", async () => {
  const w = await signingWorld();
  const bodyText = '{"phone":"13900000000"}';
  const first = await w.ask(bodyText);
  const held: any = await w.repo.reportApprovalTokenResult("t-1", first.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText,
  });
  // What approving does in the database on a token connection.
  Object.assign(w.tables.approval_requests[0], { status: "approved", decided_by_user_id: "u-lead", decided_by_actor_id: "a-lead" });

  const grant: any = await w.repo.takeApprovedRequestToken("t-1", held.request.id);
  assert.deepEqual(grant.request, { method: "PATCH", path: "/customers/C001", bodyText });
  assert.deepEqual(w.rpcCalls.find((c) => c.fn === "approval_take_for_agent")!.args, {
    p_request_id: held.request.id, p_agent_actor_id: "a-1",
  });
  const { payload } = await w.verify(grant.token);
  assert.deepEqual(
    [payload.jti, payload.requester, payload.approver, payload.body_sha256],
    [grant.callId, "li@example.com", "chen@example.com", sha256(bodyText)],
  );
  assert.notEqual(grant.callId, first.callId);
  const second = w.tables.approval_token_calls.find((c) => c.id === grant.callId);
  assert.deepEqual([second.request_id, second.approver_user_id], [held.request.id, "u-lead"]);

  await assert.rejects(
    w.repo.takeApprovedRequestToken("t-1", held.request.id),
    (e: any) => e.statusCode === 409 && e.code === "approval_not_approved",
  );

  const done: any = await w.repo.reportApprovalTokenResult("t-1", grant.callId, { outcome: "succeeded", httpStatus: 200 });
  assert.equal(done.request.status, "succeeded");
  assert.deepEqual(w.rpcCalls.find((c) => c.fn === "approval_finish")!.args, {
    p_request_id: held.request.id, p_status: "succeeded",
    p_result: { status: "succeeded", httpStatus: 200, reason: "ok", callId: grant.callId },
  });
  const last = w.tables.messages.at(-1);
  assert.equal(last.content, "[审批] crm · 已成功");
  assert.equal(last.metadata.mention_actor_ids, undefined, "the agent already has the answer");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.rpcCalls.filter((c) => c.fn === "approval_ack_notice").map((c) => c.args.p_request_id), [held.request.id]);
});

test("approving goes through the claim that knows token connections", async () => {
  const id = "55555555-5555-4555-8555-555555555555";
  const row: any = {
    id, team_id: "t-1", action_id: "act-tok", action_version: 1, requester_user_id: "u-req",
    agent_actor_id: "a-agent", session_id: SESSION, params: {}, before_values: {}, status: "pending",
    api_request: HELD,
  };
  const called: string[] = [];
  const messages: any[] = [];
  const { repo } = repoFor("member", "admin", { ...tokenTables(), approval_requests: [row], messages }, {
    approval_settle_requests: () => void called.push("settle"),
    approval_claim_request: () => {
      called.push("claim");
      row.status = "approved";
      return "approved";
    },
  });
  const out: any = await repo.approveApprovalRequest("t-1", id, {});
  assert.equal(out.status, "approved");
  assert.deepEqual(called, ["settle", "claim"]);
  assert.match(messages[0].content, new RegExp(`amuxd approval run ${id}`));
});

test("a connection's identity mode is chosen, kept when left out, and voids waiting requests when changed", async () => {
  const made = repoFor("member", "admin");
  const out: any = await made.repo.createApprovalConnection("t-1", {
    name: "crm", baseUrl: "https://crm.example.com", identityMode: "user_id",
  });
  assert.equal(out.identityMode, "user_id");
  assert.equal(made.db.writes.find((w) => w.table === "approval_connections")!.row.identity_mode, "user_id");

  const { repo, db } = tokenWorld();
  const body = { name: "crm", baseUrl: "https://crm.example.com" };
  const builtin = db.tables.approval_actions.find((a) => a.id === "act-tok")!;
  await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, identityMode: "email" });
  assert.equal(builtin.version, 1, "the same mode leaves waiting requests valid");

  const changed: any = await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, identityMode: "user_id" });
  assert.equal(changed.identityMode, "user_id");
  assert.equal(builtin.version, 2);

  const off: any = await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, status: "inactive" });
  assert.equal(off.identityMode, "user_id");
  assert.equal(builtin.version, 2);
});

test("a user_id connection signs for members without an email, from request to approval", async () => {
  const w = await signingWorld({});
  w.tables.approval_connections[0].identity_mode = "user_id";
  const bodyText = "{}";
  const first = await w.ask(bodyText);
  assert.equal((await w.verify(first.token)).payload.requester, "u-req");
  const held: any = await w.repo.reportApprovalTokenResult("t-1", first.callId, {
    outcome: "approval_required", httpStatus: 403, bodyText,
  });
  const row = w.tables.approval_requests[0];
  assert.equal(row.identity_mode, "user_id");
  Object.assign(row, { status: "approved", decided_by_user_id: "u-lead", decided_by_actor_id: "a-lead" });
  const grant: any = await w.repo.takeApprovedRequestToken("t-1", held.request.id);
  const { payload } = await w.verify(grant.token);
  assert.deepEqual([payload.identity_type, payload.requester, payload.approver], ["user_id", "u-req", "u-lead"]);
  assert.deepEqual(w.tables.approval_token_calls.map((c) => c.identity_mode), ["user_id", "user_id"]);
});
