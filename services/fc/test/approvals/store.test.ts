import { test } from "node:test";
import assert from "node:assert/strict";
import { makeApprovalsRepo } from "../../src/lib/approvals/store.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

// Minimal fake of the supabase query builder: records writes, answers selects
// from in-memory tables. Extended so insert().select().single(), update, rpc,
// order, limit, range, and PostgREST max-rows actually exercise the store.
function fakeDb(
  tables: Record<string, any[]>,
  rpc: Record<string, (args: any) => any> = {},
  opts: { maxRows?: number; failWrite?: (table: string, op: string, row: any) => boolean } = {},
) {
  const writes: Array<{ table: string; op: string; row: any }> = [];
  const maxRows = opts.maxRows ?? null;
  function from(table: string) {
    let rows = [...(tables[table] ?? [])];
    let pending: { op: string; row: any } | null = null;
    let limitN: number | null = null;
    let rangeFrom: number | null = null;
    let rangeTo: number | null = null;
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
        for (const row of incoming) current.push({ id: row.id ?? "new-id", ...row });
        rows = incoming.map((row) => ({ id: row.id ?? "new-id", ...row }));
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
      let out = rows;
      if (rangeFrom != null && rangeTo != null) out = out.slice(rangeFrom, rangeTo + 1);
      if (limitN != null) out = out.slice(0, limitN);
      if (maxRows != null) out = out.slice(0, maxRows);
      return out;
    };
    const q: any = {
      select: () => q,
      eq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] === v)), q),
      neq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] !== v)), q),
      in: (k: string, vs: unknown[]) => ((rows = rows.filter((r) => vs.includes(r[k]))), q),
      order: (k: string, opts?: { ascending?: boolean }) => {
        const dir = opts?.ascending === false ? -1 : 1;
        rows = [...rows].sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0));
        return q;
      },
      limit: (n: number) => ((limitN = n), q),
      range: (from: number, to: number) => ((rangeFrom = from), (rangeTo = to), q),
      insert: (row: any) => ((pending = { op: "insert", row }), q),
      update: (row: any) => ((pending = { op: "update", row }), q),
      delete: () => ((pending = { op: "delete", row: null }), q),
      maybeSingle: async () => {
        const failed = applyPending();
        if (failed) return failed;
        return { data: resultRows()[0] ?? null, error: null };
      },
      single: async () => q.maybeSingle(),
      then: (resolve: any, reject: any) => {
        try {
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
    tables,
    client: {
      from,
      schema: () => ({ from }),
      rpc: async (fn: string, args: any) => ({ data: rpc[fn]?.(args) ?? null, error: null }),
    },
  };
}

function repoFor(
  actorType: string,
  role: string,
  extraTables: Record<string, any[]> = {},
  extraRpc: Record<string, (args: any) => any> = {},
  fakeOpts: { maxRows?: number; failWrite?: (table: string, op: string, row: any) => boolean } = {},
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
    { current_team_role: () => role, approval_settle: () => null, ...extraRpc },
    fakeOpts,
  );
  const repo = makeApprovalsRepo({
    supabase: db.client,
    serviceRoleClient: async () => db.client,
    currentUserId: async () => "u-1",
  });
  return { repo, db };
}

test("an agent account with a copied admin role cannot manage connections", async () => {
  const { repo } = repoFor("agent", "admin");
  await assert.rejects(
    repo.createApprovalConnection("t-1", { name: "x", baseUrl: "https://a.example.com", secret: "s" }),
    (e: any) => e.code === "human_member_required",
  );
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
