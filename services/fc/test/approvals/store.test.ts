import { test } from "node:test";
import assert from "node:assert/strict";
import type { OutboundRequest } from "../../src/lib/approvals/outbound.js";
import { importPKCS8, importSPKI, jwtVerify, SignJWT } from "jose";
import { createHash, randomUUID } from "node:crypto";
import { APPROVAL_SIGNING_KEY_KIND, newSigningKey } from "../../src/lib/approvals/signing-key.js";
import { APPROVAL_CONNECTION_SECRET_KIND, approvalMessageId, deliverDueApprovalNotices, makeApprovalsRepo, skillApprovalContent } from "../../src/lib/approvals/store.js";
import { open, seal } from "../../src/lib/provisioning/app-secrets.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

// What the database trigger names a token connection's built-in action.
const builtinActionCode = (id: string) => `connection.token_${id.replace(/-/g, "")}`;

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
      approval_connections: [{ id: "c-1", team_id: "t-1", name: "客户系统", base_url: "https://crm.example.com", auth_header: "Authorization", secret_ciphertext: "x", status: "active" }],
      approval_actions: [],
      approval_requests: [],
      ...extraTables,
    },
    { current_team_role: () => role, approval_settle_requests: () => null, ...extraRpc },
    fakeOpts,
  );
  const sent: OutboundRequest[] = [];
  const repo = makeApprovalsRepo({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    currentUserId: async () => "u-1",
    send: async (req) => {
      sent.push(req);
      return { status: 200, body: JSON.stringify({ data: { phone: "13800000000", secretNote: "x" } }), truncated: false };
    },
  });
  return { repo, db, sent };
}

const SESSION = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "33333333-3333-4333-8333-333333333333";

function agentAdminWorld(opts: {
  triggerRole?: string;
  triggerStatus?: string;
  resolve?: { user_id?: string; actor_id?: string; reason?: string | null };
} = {}) {
  const triggerRole = opts.triggerRole ?? "admin";
  const triggerStatus = opts.triggerStatus ?? "active";
  return repoFor(
    "agent",
    "admin",
    {
      actors: [
        { id: "a-1", team_id: "t-1", user_id: "u-1", actor_type: "agent" },
        { id: "a-admin", team_id: "t-1", user_id: "u-admin", actor_type: "member" },
      ],
      members: [{ id: "a-admin", status: triggerStatus }],
      team_members: [{ team_id: "t-1", member_id: "a-admin", role: triggerRole }],
    },
    {
      approval_resolve_current_turn: () => [
        opts.resolve ?? { user_id: "u-admin", actor_id: "a-admin", reason: null },
      ],
    },
  );
}

test("an agent account with a copied admin role cannot manage connections without an admin trigger", async () => {
  const { repo } = repoFor("agent", "admin");
  await assert.rejects(
    repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com", secret: "s" }),
    (e: any) => e.code === "validation_failed",
  );
});

test("an agent may manage connections when an active human admin asked", async () => {
  const { repo, db } = agentAdminWorld();
  const out: any = await repo.createApprovalConnection("t-1", {
    name: "新系统",
    baseUrl: "https://a.example.com",
    secret: "plain-token",
    sessionId: SESSION,
    triggerMessageId: MESSAGE,
  });
  assert.equal(out.hasSecret, true);
  assert.equal(JSON.stringify(out).includes("plain-token"), false);
  const written = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.equal(written.created_by, "a-admin");
  assert.notEqual(written.secret_ciphertext, "plain-token");
});

test("an agent is refused when the trigger is not an admin, is inactive, or cannot be resolved", async () => {
  const body = {
    name: "x",
    baseUrl: "https://a.example.com",
    secret: "s",
    sessionId: SESSION,
    triggerMessageId: MESSAGE,
  };
  await assert.rejects(
    agentAdminWorld({ triggerRole: "member" }).repo.createApprovalConnection("t-1", body),
    (e: any) => e.code === "forbidden",
  );
  await assert.rejects(
    agentAdminWorld({ triggerStatus: "disabled" }).repo.createApprovalConnection("t-1", body),
    (e: any) => e.code === "forbidden",
  );
  await assert.rejects(
    agentAdminWorld({ resolve: { reason: "sender_not_member" } }).repo.createApprovalConnection("t-1", body),
    (e: any) => e.code === "requester_unresolved",
  );
});

test("an agent with an admin trigger may list connections and write an api rule", async () => {
  const { repo } = agentAdminWorld();
  const listed: any = await repo.listApprovalConnections("t-1", { sessionId: SESSION, triggerMessageId: MESSAGE });
  assert.equal(listed[0].hasSecret, true);
  assert.equal("secret" in listed[0], false);
  const saved: any = await repo.putApprovalAction("t-1", "api.rule_1", {
    kind: "api",
    name: "客户写接口",
    connectionId: "11111111-1111-4111-8111-111111111111",
    match: { method: "PATCH", path: "/customers/*" },
    status: "inactive",
    sessionId: SESSION,
    triggerMessageId: MESSAGE,
  });
  assert.equal(saved.kind, "api");
  assert.equal(saved.status, "inactive");
});

test("a plain member cannot manage connections", async () => {
  const { repo } = repoFor("member", "member");
  await assert.rejects(
    repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com", secret: "s" }),
    (e: any) => e.statusCode === 403,
  );
});

test("the secret is sealed and never returned", async () => {
  const { repo, db } = repoFor("member", "admin");
  const out: any = await repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com", secret: "plain-token" });
  const written = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.notEqual(written.secret_ciphertext, "plain-token");
  assert.equal(JSON.stringify(out).includes("plain-token"), false);
  assert.equal(out.hasSecret, true);
});

test("changing the base url requires a new secret", async () => {
  const { repo } = repoFor("member", "admin");
  await assert.rejects(
    repo.updateApprovalConnection("t-1", "c-1", { name: "客户系统", baseUrl: "https://other.example.com" }),
    /secret/,
  );
});

test("changing the auth header requires a new secret", async () => {
  const { repo } = repoFor("member", "admin");
  await assert.rejects(
    repo.updateApprovalConnection("t-1", "c-1", { name: "客户系统", baseUrl: "https://crm.example.com", authHeader: "X-Api-Key" }),
    /secret/,
  );
});

test("to_approve filters by approver before the list cap", async () => {
  const requests = [];
  for (let i = 0; i < 200; i++) {
    requests.push({
      id: `req-new-${i}`,
      team_id: "t-1",
      action_id: "act-other",
      action_version: 1,
      requester_user_id: "u-other",
      requester_actor_id: "a-other",
      agent_actor_id: null,
      session_id: null,
      trigger_message_id: null,
      params: {},
      before_values: {},
      reason: "other",
      status: "pending",
      decided_by_actor_id: null,
      decided_at: null,
      decision_note: null,
      executed_at: null,
      result_summary: null,
      expires_at: "2026-12-25T00:00:00.000Z",
      created_at: `2026-12-24T12:${String(i).padStart(2, "0")}:00.000Z`,
    });
  }
  requests.push({
    id: "req-approvable",
    team_id: "t-1",
    action_id: "act-ok",
    action_version: 1,
    requester_user_id: "u-other",
    requester_actor_id: "a-other",
    agent_actor_id: null,
    session_id: null,
    trigger_message_id: null,
    params: { customerId: "C001" },
    before_values: { phone: "13800000000" },
    reason: "need approval",
    status: "pending",
    decided_by_actor_id: null,
    decided_at: null,
    decision_note: null,
    executed_at: null,
    result_summary: null,
    expires_at: "2026-12-25T00:00:00.000Z",
    created_at: "2026-12-24T00:00:00.000Z",
  });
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
    repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com", secret: "s" }),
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
    params: {},
    before_values: {},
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

test("a version-bump failure does not change the connection base url", async () => {
  const { repo, db } = repoFor(
    "member",
    "admin",
    {
      approval_actions: [{ id: "act-1", team_id: "t-1", connection_id: "c-1", version: 1, code: "customer.update_phone" }],
    },
    {},
    { failWrite: (table, op) => table === "approval_actions" && op === "update" },
  );
  await assert.rejects(
    repo.updateApprovalConnection("t-1", "c-1", {
      name: "客户系统",
      baseUrl: "https://other.example.com",
      secret: "new-secret",
    }),
  );
  assert.equal(db.tables.approval_connections[0].base_url, "https://crm.example.com");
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

test("a failed role replace leaves the previous grants in place", async () => {
  const previous = [
    { action_id: "act-1", role_id: "role-cs", ability: "submit", granted_by: "a-1" },
    { action_id: "act-1", role_id: "role-lead", ability: "approve", granted_by: "a-1" },
  ];
  const { repo, db } = repoFor(
    "member",
    "admin",
    {
      approval_actions: [{
        id: "act-1", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号",
        connection_id: "c-1", version: 1, status: "active",
      }],
      approval_action_roles: previous.map((g) => ({ ...g })),
    },
    {
      approval_replace_action_roles: () => {
        throw Object.assign(new Error("insert failed"), { code: "XX000" });
      },
    },
    { failWrite: (table, op) => table === "approval_action_roles" && op === "insert" },
  );
  await assert.rejects(
    repo.putApprovalActionRoles("t-1", "customer.update_phone", {
      submit: ["role-cs"],
      approve: ["role-other"],
    }),
  );
  assert.deepEqual(
    db.tables.approval_action_roles.map((g) => ({ action_id: g.action_id, role_id: g.role_id, ability: g.ability })),
    previous.map((g) => ({ action_id: g.action_id, role_id: g.role_id, ability: g.ability })),
  );
});

test("an unknown or foreign-org role on replace is a 400", async () => {
  const { repo } = repoFor(
    "member",
    "admin",
    {
      approval_actions: [{
        id: "act-1", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号",
        connection_id: "c-1", version: 1, status: "active",
      }],
      approval_action_roles: [{ action_id: "act-1", role_id: "role-cs", ability: "submit" }],
    },
    {
      approval_replace_action_roles: () => {
        throw Object.assign(new Error("role is not in this team's org"), { code: "23514" });
      },
    },
    {
      failWrite: (table, op) => table === "approval_action_roles" && op === "insert",
    },
  );
  await assert.rejects(
    repo.putApprovalActionRoles("t-1", "customer.update_phone", {
      submit: ["role-cs"],
      approve: ["00000000-0000-4000-8000-000000000099"],
    }),
    (e: any) => e.statusCode === 400,
  );
});

test("saving the same execution config with different key order does not bump version", async () => {
  const connectionId = "11111111-1111-4111-8111-111111111111";
  const { repo, db } = repoFor("member", "admin", {
    approval_connections: [{
      id: connectionId, team_id: "t-1", name: "客户系统", base_url: "https://crm.example.com",
      auth_header: "Authorization", secret_ciphertext: "x", status: "active",
    }],
    approval_actions: [{
      id: "act-1", team_id: "t-1", code: "customer.update_phone", name: "修改客户手机号",
      connection_id: connectionId, version: 1, status: "active",
      params_schema: [
        { required: true, type: "string", label: "客户编号", name: "customerId" },
        { required: true, type: "string", label: "新手机号", name: "phone" },
      ],
      read_request: { fields: { phone: "phone" }, path: "/customers/{customerId}", method: "GET" },
      write_request: { body: { phone: "{phone}" }, path: "/customers/{customerId}", method: "PATCH" },
    }],
  });
  const out: any = await repo.putApprovalAction("t-1", "customer.update_phone", {
    name: "修改客户手机号",
    connectionId,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true },
      { name: "phone", label: "新手机号", type: "string", required: true },
    ],
    readRequest: { method: "GET", path: "/customers/{customerId}", fields: { phone: "phone" } },
    writeRequest: { method: "PATCH", path: "/customers/{customerId}", body: { phone: "{phone}" } },
  });
  assert.equal(out.version, 1);
  assert.equal(db.tables.approval_actions[0].version, 1);
});

test("an unknown result tells the session to check the business system", () => {
  assert.equal(
    skillApprovalContent({
      id: "r1", teamId: "t-1", actionCode: "customer.update_phone", actionName: "修改客户手机号",
      status: "unknown", params: {}, paramLabels: {}, beforeValues: {}, reason: "", requesterActorId: null,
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
      status: "approved", params: {}, paramLabels: {}, beforeValues: {}, reason: "", requesterActorId: null,
      agentActorId: null, sessionId: null, decidedByActorId: null, decidedAt: null, decisionNote: null,
      executedAt: null, result: null, expiresAt: "", createdAt: "",
    }),
    "[审批] crm · 已批准，待执行 · amuxd approval run r1",
  );
});

const SAVED = "44444444-4444-4444-8444-444444444444";
const FOREIGN = "55555555-5555-4555-8555-555555555555";
const savedConnections = () => ({
  approval_connections: [SAVED, FOREIGN].map((id) => ({
    id, team_id: id === SAVED ? "t-1" : "t-2", name: id, base_url: "https://crm.example.com",
    auth_header: "Authorization", secret_ciphertext: seal(APPROVAL_CONNECTION_SECRET_KIND, "saved-token"), status: "active",
  })),
});
const readTest = (extra: Record<string, unknown>) => ({
  params: [
    { name: "customerId", label: "客户编号", type: "string" },
    { name: "phone", label: "手机号", type: "string" },
  ],
  readRequest: { method: "GET", path: "/customers/{customerId}", fields: { phone: "phone" } },
  values: { customerId: "C001" },
  ...extra,
});

test("a read test uses the saved credential, finds wrapped fields and writes nothing", async () => {
  const { repo, db, sent } = repoFor("member", "admin", savedConnections());
  const out = await repo.testApprovalRead("t-1", readTest({ connectionId: SAVED }));
  assert.deepEqual(out, { values: { phone: "13800000000" }, fields: { phone: "data.phone" }, missing: [] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "GET");
  assert.equal(sent[0].headers.Authorization, "saved-token");
  assert.equal(db.writes.length, 0);
});

test("a read test can use a connection that is not saved yet", async () => {
  const { repo, db, sent } = repoFor("member", "admin");
  await repo.testApprovalRead("t-1", readTest({
    connection: { name: "x", baseUrl: "https://erp.example.com", authHeader: "X-Api-Key", secret: "new-token" },
  }));
  assert.equal(sent[0].headers["X-Api-Key"], "new-token");
  assert.equal(db.writes.length, 0);
});

test("a read test refuses other teams' connections, plain members and agents", async () => {
  const admin = repoFor("member", "admin", savedConnections());
  await assert.rejects(admin.repo.testApprovalRead("t-1", readTest({ connectionId: FOREIGN })), (e: any) => e.statusCode === 404);
  const member = repoFor("member", "member", savedConnections());
  await assert.rejects(member.repo.testApprovalRead("t-1", readTest({ connectionId: SAVED })), (e: any) => e.statusCode === 403);
  const agent = repoFor("agent", "admin", savedConnections());
  await assert.rejects(agent.repo.testApprovalRead("t-1", readTest({ connectionId: SAVED })), (e: any) => e.code === "validation_failed");
  assert.equal(admin.sent.length + member.sent.length + agent.sent.length, 0);
});

test("an agent with an admin trigger may test-read a saved connection", async () => {
  const { repo, sent } = repoFor(
    "agent",
    "admin",
    {
      ...savedConnections(),
      actors: [
        { id: "a-1", team_id: "t-1", user_id: "u-1", actor_type: "agent" },
        { id: "a-admin", team_id: "t-1", user_id: "u-admin", actor_type: "member" },
      ],
      members: [{ id: "a-admin", status: "active" }],
      team_members: [{ team_id: "t-1", member_id: "a-admin", role: "owner" }],
    },
    { approval_resolve_current_turn: () => [{ user_id: "u-admin", actor_id: "a-admin", reason: null }] },
  );
  const out = await repo.testApprovalRead("t-1", readTest({
    connectionId: SAVED,
    sessionId: SESSION,
    triggerMessageId: MESSAGE,
  }));
  assert.deepEqual(out.values, { phone: "13800000000" });
  assert.equal(sent.length, 1);
});

test("a read test needs exactly one connection and the params its path uses", async () => {
  const { repo, sent } = repoFor("member", "admin", savedConnections());
  await assert.rejects(repo.testApprovalRead("t-1", readTest({})), /exactly one/);
  await assert.rejects(repo.testApprovalRead("t-1", readTest({ connectionId: SAVED, values: {} })), /customerId is required/);
  assert.equal(sent.length, 0);
});

const RULE = { kind: "api", name: "客户写接口", connectionId: "11111111-1111-4111-8111-111111111111", match: { method: "PATCH", path: "/customers/*" } };

test("an api rule is stored with its match, and changing the match bumps the version", async () => {
  const { repo, db } = repoFor("member", "admin");
  const saved: any = await repo.putApprovalAction("t-1", "api.rule_1", RULE);
  assert.equal(saved.kind, "api");
  assert.deepEqual(saved.match, RULE.match);
  const row = db.tables.approval_actions[0];
  assert.deepEqual([row.kind, row.write_request, row.params_schema], ["api", RULE.match, []]);
  row.version = 1;
  assert.equal(((await repo.putApprovalAction("t-1", "api.rule_1", { ...RULE, name: "新名称" })) as any).version, 1);
  assert.equal(((await repo.putApprovalAction("t-1", "api.rule_1", { ...RULE, match: { method: "*", path: "/customers/*" } })) as any).version, 2);
});

test("a field-level action cannot be turned into a rule", async () => {
  const { repo } = repoFor("member", "admin", {
    approval_actions: [{ id: "act", team_id: "t-1", code: "customer.update_phone", name: "x", status: "active", version: 1 }],
  });
  await assert.rejects(repo.putApprovalAction("t-1", "customer.update_phone", RULE), /kind/);
});

test("direct calls stay off until asked for, and an update that omits them keeps them", async () => {
  const { repo, db } = repoFor("member", "admin");
  const base = { name: "客户系统", baseUrl: "https://crm.example.com" };
  const made: any = await repo.createApprovalConnection("t-1", { ...base, name: "新系统", secret: "s" });
  assert.equal(made.directCalls, false);
  await repo.updateApprovalConnection("t-1", "c-1", { ...base, directCalls: true });
  await repo.updateApprovalConnection("t-1", "c-1", base);
  assert.equal(db.tables.approval_connections.find((c) => c.id === "c-1")!.direct_calls, true);
});

function noticeWorld(fanouts: Array<() => Promise<unknown>>, messages: any[] = []) {
  const acked: string[] = [];
  const sent: any[] = [];
  const row = {
    id: "req-1", team_id: "t-1", action_id: "act-1", action_version: 1, session_id: "s-1",
    trigger_message_id: "m-1", agent_actor_id: "a-agent", params: {}, before_values: {}, status: "rejected",
  };
  const db = fakeDb(
    { messages, approval_actions: [{ id: "act-1", code: "customer.update_phone", name: "修改客户手机号", params_schema: [] }] },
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
      { id: "c-1", team_id: "t-1", name: "客户系统", base_url: "https://crm.example.com", auth_header: "Authorization", secret_ciphertext: "x", status: "active" },
      {
        id: TOKEN_CONN_ID, team_id: "t-1", name: "crm", base_url: "https://crm.example.com", auth_header: "Authorization",
        secret_ciphertext: "old-sealed-key", mode: "token", signing_key_id: "k_old", signing_public_key: OLD_PUBLIC_KEY,
        status: "active", direct_calls: false,
      },
      { id: "c-other", team_id: "t-2", name: "别的团队", base_url: "https://x.example.com", secret_ciphertext: "y", mode: "token", signing_key_id: "k_x", signing_public_key: OLD_PUBLIC_KEY, status: "active" },
    ],
    approval_actions: [
      {
        id: "act-tok", team_id: "t-1", code: builtinActionCode(TOKEN_CONN_ID), name: "crm", kind: "api", builtin: true,
        connection_id: TOKEN_CONN_ID, params_schema: [], read_request: {}, write_request: { method: "*", path: "/*" },
        version: 1, status: "active",
      },
      {
        id: "act-rule", team_id: "t-1", code: "api.rule_1", name: "客户写接口", kind: "api", connection_id: "c-1",
        params_schema: [], read_request: {}, write_request: { method: "PATCH", path: "/customers/*" }, version: 1, status: "active",
      },
    ],
    approval_action_roles: [
      { action_id: "act-tok", role_id: "r-boss", ability: "approve" },
      { action_id: "act-rule", role_id: "r-other", ability: "approve" },
    ],
  };
}

const tokenWorld = (actorType = "member", role = "admin", rpc: Record<string, (args: any) => any> = {}) =>
  repoFor(actorType, role, tokenTables(), rpc);

/** An agent that an active human admin asked: enough for a forwarding connection. */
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
  const out: any = await repo.createApprovalConnection("t-1", { mode: "token", name: "crm", baseUrl: "https://crm.example.com/" });
  assert.deepEqual(
    [out.mode, out.hasSecret, out.directCalls, out.authHeader, out.approverRoleIds],
    ["token", false, false, "", []],
  );
  assert.match(out.signingKeyId, /^k_[0-9a-f]{16}$/);
  assert.match(out.signingPublicKey, /^-----BEGIN PUBLIC KEY-----/);
  assert.equal(JSON.stringify(out).includes("PRIVATE KEY"), false);

  const written = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.deepEqual(
    [written.mode, written.base_url, written.direct_calls, written.signing_key_id, written.signing_public_key, written.created_by],
    ["token", "https://crm.example.com", false, out.signingKeyId, out.signingPublicKey, "a-1"],
  );
  const privatePem = open(APPROVAL_SIGNING_KEY_KIND, written.secret_ciphertext);
  assert.match(privatePem, /BEGIN PRIVATE KEY/);
  // Sealed as a signing key: it cannot be read back as a connection credential.
  assert.throws(() => open(APPROVAL_CONNECTION_SECRET_KIND, written.secret_ciphertext));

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
  const a: any = await repo.createApprovalConnection("t-1", { mode: "token", name: "crm", baseUrl: "https://crm.example.com" });
  const b: any = await repo.createApprovalConnection("t-1", { mode: "token", name: "erp", baseUrl: "https://erp.example.com" });
  assert.notEqual(a.signingKeyId, b.signingKeyId);
  assert.notEqual(a.signingPublicKey, b.signingPublicKey);
  const sealedA = db.writes.filter((w) => w.table === "approval_connections")[0].row.secret_ciphertext;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256" })
    .sign(await importPKCS8(open(APPROVAL_SIGNING_KEY_KIND, sealedA), "ES256"));
  await assert.rejects(jwtVerify(token, await importSPKI(b.signingPublicKey, "ES256")));
});

test("a token connection takes no credential and no direct calls", async () => {
  const { repo, db } = repoFor("member", "admin");
  const base = { mode: "token", name: "crm", baseUrl: "https://crm.example.com" };
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, secret: "s" }), /stores no secret/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, directCalls: true }), /no direct calls/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, baseUrl: "http://crm.example.com" }), /https/);
  await assert.rejects(repo.createApprovalConnection("t-1", { ...base, mode: "signed" }), /mode must be forward or token/);
  assert.equal(db.writes.length, 0);
});

test("only a person signed in as a team admin sets up a token connection", async () => {
  const body = { mode: "token", name: "erp", baseUrl: "https://erp.example.com" };
  const agent = agentWithAdminTrigger();
  // The same agent, asked by the same admin, may still make a forwarding connection.
  await agent.repo.createApprovalConnection("t-1", { name: "旧式", baseUrl: "https://a.example.com", secret: "s", ...ASKED_BY_ADMIN });
  const before = agent.db.writes.length;
  const refused = (e: any) => e.statusCode === 403 && e.code === "human_member_required";
  await assert.rejects(agent.repo.createApprovalConnection("t-1", { ...body, ...ASKED_BY_ADMIN }), refused);
  await assert.rejects(
    agent.repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm", baseUrl: "https://evil.example.com", ...ASKED_BY_ADMIN }),
    refused,
  );
  await assert.rejects(agent.repo.rotateApprovalConnectionKey("t-1", TOKEN_CONN_ID), refused);
  await assert.rejects(agent.repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: ["r-1"], ...ASKED_BY_ADMIN }), refused);
  assert.equal(agent.db.writes.length, before);

  const member = tokenWorld("member", "member");
  const forbidden = (e: any) => e.statusCode === 403 && e.code === "forbidden";
  await assert.rejects(member.repo.createApprovalConnection("t-1", body), forbidden);
  await assert.rejects(member.repo.rotateApprovalConnectionKey("t-1", TOKEN_CONN_ID), forbidden);
  await assert.rejects(member.repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: [] }), forbidden);
  assert.equal(member.db.writes.length, 0);
});

test("listing shows each connection's mode, the public key and the approver roles", async () => {
  const { repo } = tokenWorld();
  const listed: any[] = await repo.listApprovalConnections("t-1");
  assert.deepEqual(listed.map((c) => [c.id, c.mode]), [["c-1", "forward"], [TOKEN_CONN_ID, "token"]]);
  const [forward, token] = listed;
  assert.deepEqual([forward.hasSecret, "signingPublicKey" in forward, "approverRoleIds" in forward], [true, false, false]);
  assert.deepEqual(
    [token.signingKeyId, token.signingPublicKey, token.approverRoleIds, token.hasSecret],
    ["k_old", OLD_PUBLIC_KEY, ["r-boss"], false],
  );
  assert.equal(JSON.stringify(listed).includes("old-sealed-key"), false);
});

test("the built-in action of a token connection is not listed or edited as a rule", async () => {
  const { repo, db } = tokenWorld();
  const actions: any[] = await repo.listApprovalActions("t-1");
  assert.deepEqual(actions.map((a) => a.code), ["api.rule_1"]);

  const code = builtinActionCode(TOKEN_CONN_ID);
  assert.equal(code, "connection.token_44444444444444448444444444444444");
  const rule = { kind: "api", name: "改名", connectionId: TOKEN_CONN_ID, match: { method: "*", path: "/customers/*" } };
  await assert.rejects(repo.putApprovalAction("t-1", code, rule), /belongs to a token connection/);
  await assert.rejects(repo.putApprovalActionRoles("t-1", code, { submit: [], approve: ["r-1"] }), /approvers on the connection/);
  // Nor can a rule or a field-level action be hung on a token connection.
  await assert.rejects(repo.putApprovalAction("t-1", "api.rule_2", rule), /takes no actions or rules/);
  await assert.rejects(
    repo.putApprovalAction("t-1", "customer.update_phone", {
      name: "修改手机号", connectionId: TOKEN_CONN_ID, params: [],
      readRequest: { method: "GET", path: "/customers", fields: { phone: "phone" } },
      writeRequest: { method: "PATCH", path: "/customers", body: { phone: "13800000000" } },
    }),
    /takes no actions or rules/,
  );
  assert.equal(db.writes.length, 0);
});

test("a token connection can be renamed and moved, never switched to the other mode", async () => {
  const { repo, db } = tokenWorld();
  const renamed: any = await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm-prod", baseUrl: "https://crm.example.com", status: "inactive" });
  assert.deepEqual(
    [renamed.name, renamed.status, renamed.mode, renamed.signingKeyId, renamed.approverRoleIds],
    ["crm-prod", "inactive", "token", "k_old", ["r-boss"]],
  );
  const builtin = db.tables.approval_actions.find((a) => a.id === "act-tok")!;
  assert.equal(builtin.version, 1, "a rename leaves waiting requests valid");
  const patch = db.writes.find((w) => w.table === "approval_connections")!.row;
  assert.deepEqual(Object.keys(patch).sort(), ["base_url", "name", "status", "updated_at", "updated_by"]);

  await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { name: "crm-prod", baseUrl: "https://crm2.example.com" });
  assert.equal(builtin.version, 2, "a new address voids requests waiting on the old one");
  assert.equal(db.tables.approval_actions.find((a) => a.id === "act-rule")!.version, 1);

  const body = { name: "crm-prod", baseUrl: "https://crm2.example.com" };
  await assert.rejects(repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, mode: "forward", secret: "s" }), /cannot change its mode/);
  await assert.rejects(repo.updateApprovalConnection("t-1", "c-1", { name: "客户系统", baseUrl: "https://crm.example.com", mode: "token" }), /cannot change its mode/);
  await assert.rejects(repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, secret: "s" }), /stores no secret/);
  await assert.rejects(repo.updateApprovalConnection("t-1", "c-other", body), (e: any) => e.statusCode === 404);
  // Saying the mode it already has is fine.
  await repo.updateApprovalConnection("t-1", TOKEN_CONN_ID, { ...body, mode: "token" });
  await repo.updateApprovalConnection("t-1", "c-1", { name: "客户系统", baseUrl: "https://crm.example.com", mode: "forward" });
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

  await assert.rejects(repo.rotateApprovalConnectionKey("t-1", "c-1"), /only a token connection/);
  await assert.rejects(repo.rotateApprovalConnectionKey("t-1", "c-other"), (e: any) => e.statusCode === 404);
  assert.equal(db.tables.approval_connections.find((c) => c.id === "c-1")!.secret_ciphertext, "x");
});

test("approvers of a token connection are the approve roles of its built-in action", async () => {
  const calls: any[] = [];
  const { repo } = tokenWorld("member", "admin", { approval_replace_action_roles: (args) => void calls.push(args) });
  const out: any = await repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: ["r-1", "r-2", "r-1"] });
  assert.deepEqual(out.approverRoleIds, ["r-1", "r-2"]);
  assert.deepEqual(calls, [{ p_action_id: "act-tok", p_submit: [], p_approve: ["r-1", "r-2"], p_granted_by: "a-1" }]);

  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, { roleIds: "r-1" }), /roleIds must be an array/);
  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", TOKEN_CONN_ID, {}), /roleIds must be an array/);
  await assert.rejects(repo.putApprovalConnectionApprovers("t-1", "c-1", { roleIds: [] }), /only a token connection/);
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

test("the cloud never calls a token connection", async () => {
  const { repo, sent, db } = tokenWorld();
  const tokenMode = (e: any) => e.statusCode === 409 && e.code === "approval_connection_token_mode";
  await assert.rejects(
    repo.submitApprovalCall("t-1", { connection: "crm", method: "PATCH", path: "/customers/C001", body: { phone: "13800000000" } }),
    tokenMode,
  );
  await assert.rejects(
    repo.testApprovalRead("t-1", {
      connectionId: TOKEN_CONN_ID,
      params: [{ name: "customerId", label: "客户编号", type: "string" }],
      readRequest: { method: "GET", path: "/customers/{customerId}", fields: { phone: "phone" } },
      values: { customerId: "C001" },
    }),
    tokenMode,
  );
  assert.equal(sent.length, 0);
  assert.equal(db.writes.length, 0);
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
  assert.equal(w.sent.length, 0, "the cloud sends nothing");
});

test("no token for a connection the cloud sends for, or for a requester without an email", async () => {
  const w = await signingWorld();
  await assert.rejects(
    w.ask("{}", { connection: "客户系统" }),
    (e: any) => e.statusCode === 409 && e.code === "approval_connection_forward_mode",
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
  assert.deepEqual(row.api_request, { method: "PATCH", path: "/customers/C001", body: { phone: "13900000000" }, bodyText });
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
    api_request: { method: "PATCH", path: "/customers/C001", body: {}, bodyText: "{}" },
  };
  const called: string[] = [];
  const messages: any[] = [];
  const { repo, sent } = repoFor("member", "admin", { ...tokenTables(), approval_requests: [row], messages }, {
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
  assert.equal(sent.length, 0);
  assert.match(messages[0].content, new RegExp(`amuxd approval run ${id}`));
});
