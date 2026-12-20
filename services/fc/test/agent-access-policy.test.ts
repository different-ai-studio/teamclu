// Team agent use policies at the repository layer: the access-policy and
// legacy access endpoints go through the SECURITY DEFINER RPCs, and every path
// that would start a team agent's turn asks agents_not_permitted first
// (docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md).
// The judgment itself is SQL, covered by team_agent_access_policy.test.sql.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSupabaseBusinessRepository } from "../src/lib/supabase-repo.js";
import { validateAgentAccessPolicyUpdate } from "../src/lib/agent-access-policy.js";
import { mapAgentAccessRpcError } from "../src/lib/supabase-repo/agent-access.js";
import { ApiError } from "../src/lib/http-utils.js";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";

type Call = { table?: string; rpc?: string; op: string; args?: any };

// Each table answers with its seeded rows whatever the filter; each RPC with
// its seeded value or error. Enough for asserting which calls were made.
function fakeSupabase({
  tables = {} as Record<string, any[]>,
  rpc = {} as Record<string, any>,
  rpcErrors = {} as Record<string, any>,
  userId = "user-1" as string | null,
} = {}) {
  const calls: Call[] = [];
  const query = (table: string, rows: any[]) => {
    const q: any = {
      select: () => q,
      eq: () => q,
      in: (_c: string, values: any[]) => { calls.push({ table, op: "in", args: values }); return q; },
      is: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      single: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: any, reject: any) => Promise.resolve({ data: rows, error: null }).then(resolve, reject),
    };
    return q;
  };
  const client: any = {
    calls,
    auth: { getUser: async () => ({ data: { user: userId ? { id: userId } : null }, error: null }) },
    async rpc(name: string, args: any) {
      calls.push({ rpc: name, op: "rpc", args });
      return { data: name in rpc ? rpc[name] : null, error: rpcErrors[name] ?? null };
    },
    from(table: string) {
      const rows = tables[table] ?? [];
      return {
        select: (...a: any[]) => { calls.push({ table, op: "select", args: a }); return query(table, rows); },
        insert: (row: any) => {
          calls.push({ table, op: "insert", args: row });
          const q = query(table, rows.length ? rows : [row]);
          return { ...q, select: () => q };
        },
        upsert: (row: any) => {
          calls.push({ table, op: "upsert", args: row });
          const q = query(table, Array.isArray(row) ? row : [row]);
          return { ...q, select: () => q };
        },
        update: (row: any) => { calls.push({ table, op: "update", args: row }); return query(table, rows); },
        delete: () => { calls.push({ table, op: "delete" }); return query(table, rows); },
      };
    },
    schema() { return client; },
  };
  return client;
}

function repoOver(supabase: any) {
  return createSupabaseBusinessRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    accessToken: "caller-token",
    createClient: () => supabase,
    createServiceRoleClient: () => supabase,
  });
}

const POLICY_ROW = {
  agentId: "agent-b",
  visibility: "team",
  mode: "restricted",
  owner: { actorId: "actor-owner", displayName: "Owner" },
  members: [{ actorId: "actor-m", displayName: "Mia", level: "prompt" }],
  roles: [{ roleId: "role-sales", code: "sales", name: "销售", status: "active", level: "admin" }],
  canEdit: true,
};

const MESSAGE_ROW = {
  id: "msg-1",
  team_id: "team-1",
  session_id: "session-1",
  sender_actor_id: "actor-1",
  kind: "text",
  content: "hi",
  metadata: {},
  created_at: "2026-12-20T00:00:00Z",
};

const isNotPermitted = (ids: string[], names: string[]) => (err: any) => {
  assert.ok(err instanceof ApiError);
  assert.equal(err.statusCode, 403);
  assert.equal(err.code, "agent_not_permitted");
  assert.deepEqual(err.details, { agentIds: ids, agentNames: names });
  return true;
};

// --- access policy ---------------------------------------------------------

test("getAgentAccessPolicy reads the get_agent_access_policy RPC", async () => {
  const sb = fakeSupabase({ rpc: { get_agent_access_policy: POLICY_ROW } });
  const out = await repoOver(sb).getAgentAccessPolicy("agent-b");
  assert.deepEqual(sb.calls.filter((c) => c.rpc), [
    { rpc: "get_agent_access_policy", op: "rpc", args: { p_agent_id: "agent-b" } },
  ]);
  assert.deepEqual(out, POLICY_ROW);
});

test("setAgentAccessPolicy replaces the whole policy in one RPC", async () => {
  const sb = fakeSupabase({ rpc: { set_agent_access_policy: POLICY_ROW } });
  const update = {
    mode: "restricted" as const,
    members: [{ actorId: "actor-m", level: "prompt" as const }],
    roles: [{ roleId: "role-sales", level: "admin" as const }],
  };
  const out = await repoOver(sb).setAgentAccessPolicy("agent-b", update);
  assert.deepEqual(sb.calls.filter((c) => c.rpc).map((c) => c.args), [
    { p_agent_id: "agent-b", p_mode: "restricted", p_members: update.members, p_roles: update.roles },
  ]);
  assert.equal(out.mode, "restricted");
  assert.ok(sb.calls.every((c) => c.table !== "agent_member_access" && c.table !== "agent_role_access"));
});

for (const [code, status, apiCode] of [
  ["P0002", 404, "not_found"],
  ["42501", 403, "forbidden"],
  ["22023", 400, "validation_failed"],
  ["55000", 409, "conflict"],
] as const) {
  test(`access policy RPC error ${code} maps to ${status}`, async () => {
    const error = { code, message: `raised ${code}` };
    const sb = fakeSupabase({ rpcErrors: { get_agent_access_policy: error, set_agent_access_policy: error } });
    const repo = repoOver(sb);
    const check = (err: any) => err.statusCode === status && err.code === apiCode && err.message === `raised ${code}`;
    await assert.rejects(repo.getAgentAccessPolicy("agent-b"), check);
    await assert.rejects(
      repo.setAgentAccessPolicy("agent-b", { mode: "everyone", members: [], roles: [] }),
      check,
    );
  });
}

test("an unknown RPC error passes through unmapped", () => {
  const error = { code: "XX000", message: "boom" };
  assert.equal(mapAgentAccessRpcError(error), error);
});

test("validateAgentAccessPolicyUpdate accepts the documented body and rejects the rest", () => {
  assert.deepEqual(validateAgentAccessPolicyUpdate({ mode: "everyone" }), { mode: "everyone", members: [], roles: [] });
  assert.deepEqual(
    validateAgentAccessPolicyUpdate({
      mode: "restricted",
      members: [{ actorId: "a", level: "admin", extra: 1 }],
      roles: [{ roleId: "r", level: "prompt" }],
    }),
    { mode: "restricted", members: [{ actorId: "a", level: "admin" }], roles: [{ roleId: "r", level: "prompt" }] },
  );
  for (const bad of [
    null,
    {},
    { mode: "anyone" },
    { mode: "restricted", members: {} },
    { mode: "restricted", members: [{ actorId: "a", level: "view" }] },
    { mode: "restricted", members: [{ level: "prompt" }] },
    { mode: "restricted", roles: [{ roleId: "r", level: "owner" }] },
    { mode: "restricted", roles: [{ roleId: "", level: "prompt" }] },
  ]) {
    assert.throws(() => validateAgentAccessPolicyUpdate(bad), (err: any) => err.statusCode === 400, JSON.stringify(bad));
  }
});

// --- legacy access endpoints ---------------------------------------------

test("legacy grant, revoke, list and remove-by-id go through the access RPCs", async () => {
  const grantRow = {
    id: "ama-1", agent_id: "agent-b", member_id: "actor-m", permission_level: "prompt",
    granted_by_member_id: "actor-owner", created_at: null, updated_at: null,
  };
  const sb = fakeSupabase({
    rpc: { grant_agent_member_access: [grantRow], list_agent_member_access: [grantRow] },
  });
  const repo = repoOver(sb);
  const granted = await repo.grantAgentAccess("agent-b", { actorId: "actor-m", role: "prompt" });
  assert.equal(granted.actorId, "actor-m");
  assert.equal(granted.role, "prompt");
  const listed = await repo.listAgentAccess("agent-b");
  assert.equal(listed.items.length, 1);
  await repo.revokeAgentAccess("agent-b", "actor-m");
  await repo.removeAgentAccessById("ama-1");
  assert.deepEqual(sb.calls.filter((c) => c.rpc).map((c) => [c.rpc, c.args]), [
    ["grant_agent_member_access", { p_agent_id: "agent-b", p_member_id: "actor-m", p_permission_level: "prompt" }],
    ["list_agent_member_access", { p_agent_id: "agent-b" }],
    ["revoke_agent_member_access", { p_agent_id: "agent-b", p_member_id: "actor-m" }],
    ["revoke_agent_member_access_by_id", { p_access_id: "ama-1" }],
  ]);
  assert.ok(sb.calls.every((c) => c.table !== "agent_member_access"), "no direct table writes");
});

test("a legacy grant by a non-manager is 403", async () => {
  const sb = fakeSupabase({ rpcErrors: { grant_agent_member_access: { code: "42501", message: "not a manager" } } });
  await assert.rejects(
    repoOver(sb).grantAgentAccess("agent-b", { actorId: "actor-m", role: "admin" }),
    (err: any) => err.statusCode === 403,
  );
});

// --- permission + listing ------------------------------------------------

for (const [level, allowed, canPrompt] of [
  ["admin", true, true],
  ["prompt", true, true],
  [null, false, false],
] as const) {
  test(`checkAgentPermission with level ${level} → allowed ${allowed}, canPrompt ${canPrompt}`, async () => {
    const sb = fakeSupabase({
      rpc: { check_agent_permission: level },
      tables: { agents: [{ visibility: "team", use_policy: "restricted" }] },
    });
    assert.deepEqual(await repoOver(sb).checkAgentPermission("agent-b", "actor-m"), {
      allowed, canPrompt, role: level, usePolicy: "restricted",
    });
  });
}

for (const [rows, usePolicy] of [
  [[{ visibility: "team", use_policy: "everyone" }], "everyone"],
  [[{ visibility: "personal", use_policy: "restricted" }], null],
  [[], null],
] as const) {
  test(`checkAgentPermission reports usePolicy ${usePolicy} for ${JSON.stringify(rows)}`, async () => {
    const sb = fakeSupabase({ rpc: { check_agent_permission: null }, tables: { agents: [...rows] } });
    assert.equal((await repoOver(sb).checkAgentPermission("agent-b", "actor-m")).usePolicy, usePolicy);
  });
}

test("listConnectedAgents surfaces canManage from the RPC", async () => {
  const sb = fakeSupabase({
    rpc: {
      list_connected_agents: [
        { id: "agent-b", actor_type: "agent", visibility: "team", permission_level: "admin", is_owner: false, can_manage: true },
        { id: "agent-e", actor_type: "agent", visibility: "team", permission_level: "prompt", is_owner: false, can_manage: false },
      ],
    },
  });
  const out = await repoOver(sb).listConnectedAgents("team-1");
  assert.deepEqual(out.items.map((a: any) => [a.id, a.canManage]), [["agent-b", true], ["agent-e", false]]);
});

for (const [actorType, allowed] of [["member", true], ["agent", false]] as const) {
  test(`authorizeAgentManagement with an admin row for a ${actorType} caller → ${allowed ? "allowed" : "403"}`, async () => {
    // An agent caller is rated at its owner's level (D7): enough to use the
    // agent, never to manage it.
    const sb = fakeSupabase({
      rpc: {
        list_connected_agents: [{ agent_id: "agent-b", permission_level: "admin", is_owner: false }],
      },
      tables: { actors: [{ id: "caller-1", actor_type: actorType }] },
    });
    const run = repoOver(sb).authorizeAgentManagement("agent-b", "team-1");
    if (allowed) {
      assert.deepEqual(await run, { teamId: "team-1", requesterActorId: "caller-1", isOwner: false });
    } else {
      await assert.rejects(run, (err: any) => err instanceof ApiError && err.statusCode === 403);
    }
  });
}

// --- enforcement: messages -------------------------------------------------

test("insertMessage mentioning an agent the sender may not use is 403 and inserts nothing", async () => {
  const sb = fakeSupabase({
    rpc: { agents_not_permitted: ["agent-b"] },
    tables: { actor_directory: [{ id: "agent-b", display_name: "销售助手" }], messages: [MESSAGE_ROW] },
  });
  await assert.rejects(
    repoOver(sb).insertMessage("session-1", {
      id: "msg-1",
      teamId: "team-1",
      senderActorId: "actor-1",
      content: "@销售助手 hi",
      // The sender's own id and duplicates are not asked about.
      metadata: { mention_actor_ids: ["agent-b", "agent-e", "agent-b", "actor-1"] },
    }),
    isNotPermitted(["agent-b"], ["销售助手"]),
  );
  assert.deepEqual(sb.calls.find((c) => c.rpc === "agents_not_permitted")?.args, {
    p_actor_id: "actor-1",
    p_agent_ids: ["agent-b", "agent-e"],
  });
  assert.ok(!sb.calls.some((c) => c.table === "messages" && c.op === "insert"));
});

test("insertMessage falls back to the id when the agent has no directory name", async () => {
  const sb = fakeSupabase({ rpc: { agents_not_permitted: ["agent-b"] } });
  await assert.rejects(
    repoOver(sb).insertMessage("session-1", {
      teamId: "team-1", senderActorId: "actor-1", content: "x", metadata: { mention_actor_ids: ["agent-b"] },
    }),
    isNotPermitted(["agent-b"], ["agent-b"]),
  );
});

test("insertMessage mentioning only permitted agents writes the row", async () => {
  const sb = fakeSupabase({ rpc: { agents_not_permitted: [] }, tables: { messages: [MESSAGE_ROW] } });
  const out = await repoOver(sb).insertMessage("session-1", {
    id: "msg-1", teamId: "team-1", senderActorId: "actor-1", content: "hi",
    metadata: { mention_actor_ids: ["agent-e"] },
  });
  assert.equal(out.id, "msg-1");
  assert.ok(sb.calls.some((c) => c.table === "messages" && c.op === "insert"));
});

test("insertMessage without mentions, or from an App (no sender), asks nothing", async () => {
  const sb = fakeSupabase({ tables: { messages: [MESSAGE_ROW] } });
  const repo = repoOver(sb);
  await repo.insertMessage("session-1", { id: "msg-1", teamId: "team-1", senderActorId: "actor-1", content: "hi" });
  await repo.insertMessage("session-1", {
    id: "msg-2", teamId: "team-1", senderActorId: null, content: "app action",
    metadata: { mention_actor_ids: ["agent-b"] },
  });
  assert.ok(!sb.calls.some((c) => c.rpc === "agents_not_permitted"));
});

test("a sender asking about agents for someone it cannot speak for is 403 forbidden", async () => {
  const sb = fakeSupabase({
    rpcErrors: { agents_not_permitted: { code: "42501", message: "cannot check agent permissions for another actor" } },
  });
  await assert.rejects(
    repoOver(sb).insertMessage("session-1", {
      teamId: "team-1", senderActorId: "actor-other", content: "x", metadata: { mention_actor_ids: ["agent-b"] },
    }),
    (err: any) => err.statusCode === 403 && err.code === "forbidden",
  );
});

// --- enforcement: seats ----------------------------------------------------

test("createSession with an agent the creator may not use is 403 and creates nothing", async () => {
  const sb = fakeSupabase({
    rpc: { agents_not_permitted: ["agent-b"] },
    tables: { actors: [{ id: "actor-1" }], actor_directory: [{ id: "agent-b", display_name: "B" }] },
  });
  await assert.rejects(
    repoOver(sb).createSession({
      id: "s-new", teamId: "team-1", title: "t",
      additionalActorIds: ["actor-2"], participantActorIds: ["agent-b"], primaryAgentActorId: "agent-b",
    }),
    isNotPermitted(["agent-b"], ["B"]),
  );
  assert.deepEqual(sb.calls.find((c) => c.rpc === "agents_not_permitted")?.args, {
    p_actor_id: "actor-1",
    p_agent_ids: ["actor-2", "agent-b"],
  });
  assert.ok(!sb.calls.some((c) => c.table === "sessions" && c.op === "insert"));
  assert.ok(!sb.calls.some((c) => c.table === "session_participants" && c.op === "upsert"));
});

test("upsertSessionParticipant seating a team agent the caller may not use is 403", async () => {
  const sb = fakeSupabase({
    rpc: { agents_not_permitted: ["agent-b"] },
    tables: {
      agents: [{ id: "agent-b", visibility: "team" }],
      sessions: [{ id: "session-1", team_id: "team-1" }],
      actors: [{ id: "actor-1" }],
      actor_directory: [{ id: "agent-b", display_name: "B" }],
    },
  });
  await assert.rejects(
    repoOver(sb).upsertSessionParticipant("session-1", { actorId: "agent-b" }),
    isNotPermitted(["agent-b"], ["B"]),
  );
  assert.ok(!sb.calls.some((c) => c.table === "session_participants" && c.op === "upsert"));
});

test("upsertSessionParticipant leaves an agent that is already seated alone", async () => {
  const seat = { session_id: "session-1", actor_id: "agent-b", role: "member", joined_at: null };
  const sb = fakeSupabase({
    rpc: { agents_not_permitted: ["agent-b"] },
    tables: {
      agents: [{ id: "agent-b", visibility: "team" }],
      sessions: [{ id: "session-1", team_id: "team-1" }],
      actors: [{ id: "actor-1" }],
      session_participants: [seat],
    },
  });
  const out = await repoOver(sb).upsertSessionParticipant("session-1", { actorId: "agent-b" });
  assert.equal(out.actorId, "agent-b");
});

test("upsertSessionParticipant does not judge members or personal agents", async () => {
  for (const agents of [[], [{ id: "agent-p", visibility: "personal" }]]) {
    const sb = fakeSupabase({
      rpc: { agents_not_permitted: ["anything"] },
      tables: { agents, session_participants: [{ session_id: "session-1", actor_id: "x", role: "member" }] },
    });
    await repoOver(sb).upsertSessionParticipant("session-1", { actorId: "x" });
    assert.ok(!sb.calls.some((c) => c.rpc === "agents_not_permitted"));
  }
});

// --- routes ------------------------------------------------------------------

function routeRepo(overrides: Record<string, any> = {}) {
  const calls: Array<[string, any[]]> = [];
  const repo: any = new Proxy({}, {
    get(_t, name: string) {
      if (name === "then") return undefined;
      return async (...args: any[]) => {
        calls.push([name, args]);
        if (name in overrides) return overrides[name](...args);
        return null;
      };
    },
  });
  return { repo, calls };
}

function call(repo: any, httpMethod: string, path: string, body?: any, query?: Record<string, string>) {
  return handleBusinessApiRequest({
    httpMethod,
    path,
    headers: { Authorization: "Bearer caller-token", "Content-Type": "application/json" },
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
  }, { createRepository: () => repo });
}

test("GET /v1/agents/{id}/access-policy returns the repository policy", async () => {
  const { repo, calls } = routeRepo({ getAgentAccessPolicy: async () => POLICY_ROW });
  const res = await call(repo, "GET", "/v1/agents/agent-b/access-policy");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), POLICY_ROW);
  assert.deepEqual(calls, [["getAgentAccessPolicy", ["agent-b"]]]);
});

test("PUT /v1/agents/{id}/access-policy validates before touching the repository", async () => {
  const { repo, calls } = routeRepo();
  const res = await call(repo, "PUT", "/v1/agents/agent-b/access-policy", { mode: "restricted", members: [{ actorId: "a", level: "view" }] });
  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).error.code, "validation_failed");
  assert.deepEqual(calls.filter(([n]) => n === "setAgentAccessPolicy"), []);
});

test("PUT /v1/agents/{id}/access-policy saves the normalized body", async () => {
  const { repo, calls } = routeRepo({ setAgentAccessPolicy: async () => POLICY_ROW });
  const res = await call(repo, "PUT", "/v1/agents/agent-b/access-policy", {
    mode: "restricted",
    members: [{ actorId: "actor-m", level: "prompt" }],
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.find(([n]) => n === "setAgentAccessPolicy")?.[1], [
    "agent-b",
    { mode: "restricted", members: [{ actorId: "actor-m", level: "prompt" }], roles: [] },
  ]);
});

for (const [status, code] of [[403, "forbidden"], [404, "not_found"], [409, "conflict"]] as const) {
  test(`PUT /v1/agents/{id}/access-policy surfaces ${status} ${code}`, async () => {
    const { repo } = routeRepo({
      setAgentAccessPolicy: async () => { throw new ApiError(status, code, "nope"); },
    });
    const res = await call(repo, "PUT", "/v1/agents/agent-b/access-policy", { mode: "restricted" });
    assert.equal(res.statusCode, status);
    assert.equal(JSON.parse(res.body).error.code, code);
  });
}

test("GET /v1/agents/{id}/permission reports canPrompt and usePolicy", async () => {
  const { repo } = routeRepo({
    checkAgentPermission: async () => ({ allowed: true, canPrompt: true, role: "prompt", usePolicy: "restricted" }),
  });
  const res = await call(repo, "GET", "/v1/agents/agent-b/permission", undefined, { actorId: "actor-m" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { allowed: true, canPrompt: true, role: "prompt", usePolicy: "restricted" });
});

test("POST /v1/sessions/{id}/messages answers agent_not_permitted with agentIds and agentNames", async () => {
  const { repo } = routeRepo({
    insertMessage: async () => {
      throw new ApiError(403, "agent_not_permitted", "You don't have permission to use 销售助手", {
        details: { agentIds: ["agent-b"], agentNames: ["销售助手"] },
      });
    },
  });
  const res = await call(repo, "POST", "/v1/sessions/session-1/messages", {
    id: "msg-1", teamId: "team-1", senderActorId: "actor-1", content: "@销售助手 hi",
    metadata: { mention_actor_ids: ["agent-b"] },
  });
  assert.equal(res.statusCode, 403);
  const { requestId, ...error } = JSON.parse(res.body).error;
  assert.equal(typeof requestId, "string");
  assert.deepEqual(error, {
    code: "agent_not_permitted",
    message: "You don't have permission to use 销售助手",
    details: { agentIds: ["agent-b"], agentNames: ["销售助手"] },
  });
});
