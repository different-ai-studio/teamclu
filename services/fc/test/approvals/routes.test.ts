import { test } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../../src/lib/business-api.js";

function fakeRepo() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const rec = (method: string, result: unknown = {}) => (...args: unknown[]) => {
    calls.push({ method, args });
    return Promise.resolve(result);
  };
  return {
    calls,
    listApprovalConnections: rec("listApprovalConnections", []),
    createApprovalConnection: rec("createApprovalConnection", { id: "c-1" }),
    updateApprovalConnection: rec("updateApprovalConnection", { id: "c-1" }),
    rotateApprovalConnectionKey: rec("rotateApprovalConnectionKey", { id: "c-1", signingKeyId: "k_new" }),
    putApprovalConnectionApprovers: rec("putApprovalConnectionApprovers", { id: "c-1", approverRoleIds: ["r-1"] }),
    listApprovalActions: rec("listApprovalActions", []),
    testApprovalRead: rec("testApprovalRead", { values: {}, fields: {}, missing: [] }),
    putApprovalAction: rec("putApprovalAction", { code: "customer.update_phone" }),
    putApprovalActionRoles: rec("putApprovalActionRoles", { code: "customer.update_phone" }),
    submitApprovalRequest: rec("submitApprovalRequest", { decision: "require_approval", request: { id: "r-1" } }),
    submitApprovalCall: rec("submitApprovalCall", { decision: "allow", result: { httpStatus: 200, body: "{}" } }),
    listApprovalRequests: rec("listApprovalRequests", []),
    getApprovalRequest: rec("getApprovalRequest", { id: "r-1" }),
    approveApprovalRequest: rec("approveApprovalRequest", { id: "r-1", status: "succeeded" }),
    rejectApprovalRequest: rec("rejectApprovalRequest", { id: "r-1", status: "rejected" }),
    issueApprovalToken: rec("issueApprovalToken", { callId: "k-1", token: "jwt", baseUrl: "https://crm.example.com" }),
    reportApprovalTokenResult: rec("reportApprovalTokenResult", { recorded: true }),
    takeApprovedRequestToken: rec("takeApprovedRequestToken", { callId: "k-2", token: "jwt" }),
  };
}

function call(repo: unknown, httpMethod: string, path: string, body?: unknown) {
  return handleBusinessApiRequest(
    {
      headers: { Authorization: "Bearer caller-token" },
      httpMethod,
      path,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as never,
    { createRepository: () => repo } as never,
  );
}

test("submit returns 201 with the pending request", async () => {
  const repo = fakeRepo();
  const res = await call(repo, "POST", "/v1/teams/t-1/approval-requests", { action: "customer.update_phone", params: {} });
  assert.equal(res.statusCode, 201);
  assert.equal(repo.calls[0].method, "submitApprovalRequest");
  assert.equal(repo.calls[0].args[0], "t-1");
});

test("a call answers 200 when it was sent and 201 when it waits", async () => {
  const repo = fakeRepo();
  const body = { connection: "crm", method: "POST", path: "/orders" };
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-calls", body)).statusCode, 200);
  assert.deepEqual(repo.calls[0], { method: "submitApprovalCall", args: ["t-1", body] });
  repo.submitApprovalCall = () => Promise.resolve({ decision: "require_approval" });
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-calls", body)).statusCode, 201);
});

test("list requires a known view", async () => {
  const repo = fakeRepo();
  const bad = await call(repo, "GET", "/v1/teams/t-1/approval-requests?view=all");
  assert.equal(bad.statusCode, 400);
  const ok = await call(repo, "GET", "/v1/teams/t-1/approval-requests?view=to_approve");
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(repo.calls[0].args, ["t-1", "to_approve"]);
});

test("approve and reject pass the request id and body", async () => {
  const repo = fakeRepo();
  const a = await call(repo, "POST", "/v1/teams/t-1/approval-requests/r-1/approve", { note: "ok" });
  assert.equal(a.statusCode, 200);
  assert.deepEqual(repo.calls[0].args, ["t-1", "r-1", { note: "ok" }]);
  const r = await call(repo, "POST", "/v1/teams/t-1/approval-requests/r-1/reject", { note: "不对" });
  assert.equal(r.statusCode, 200);
  assert.equal(repo.calls[1].method, "rejectApprovalRequest");
});

test("a read test reaches the repository", async () => {
  const repo = fakeRepo();
  const res = await call(repo, "POST", "/v1/teams/t-1/approval-actions/test-read", { values: {} });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(repo.calls[0], { method: "testApprovalRead", args: ["t-1", { values: {} }] });
});

test("config routes reach the repository", async () => {
  const repo = fakeRepo();
  assert.equal((await call(repo, "GET", "/v1/teams/t-1/approval-connections?sessionId=s-1&triggerMessageId=m-1")).statusCode, 200);
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-connections", {})).statusCode, 201);
  assert.equal((await call(repo, "PATCH", "/v1/teams/t-1/approval-connections/c-1", {})).statusCode, 200);
  assert.equal((await call(repo, "PUT", "/v1/teams/t-1/approval-actions/customer.update_phone", {})).statusCode, 200);
  assert.equal((await call(repo, "PUT", "/v1/teams/t-1/approval-actions/customer.update_phone/roles", {})).statusCode, 200);
  assert.deepEqual(
    repo.calls.map((c) => c.method),
    ["listApprovalConnections", "createApprovalConnection", "updateApprovalConnection", "putApprovalAction", "putApprovalActionRoles"],
  );
  assert.deepEqual(repo.calls[0].args, ["t-1", { sessionId: "s-1", triggerMessageId: "m-1" }]);
});

test("a token connection's key and approvers have their own routes", async () => {
  const repo = fakeRepo();
  const rotated = await call(repo, "POST", "/v1/teams/t-1/approval-connections/c-1/rotate-key");
  assert.equal(rotated.statusCode, 200);
  assert.equal(JSON.parse(rotated.body).signingKeyId, "k_new");
  const approvers = await call(repo, "PUT", "/v1/teams/t-1/approval-connections/c-1/approvers", { roleIds: ["r-1"] });
  assert.equal(approvers.statusCode, 200);
  assert.deepEqual(repo.calls, [
    { method: "rotateApprovalConnectionKey", args: ["t-1", "c-1"] },
    { method: "putApprovalConnectionApprovers", args: ["t-1", "c-1", { roleIds: ["r-1"] }] },
  ]);
});

test("the token routes hand the team, the ids and the body to the repository", async () => {
  const repo = fakeRepo();
  const ask = { connection: "crm", method: "PATCH", path: "/customers/C001", bodySha256: "0".repeat(64) };
  const issued = await call(repo, "POST", "/v1/teams/t-1/approval-tokens", ask);
  assert.equal(issued.statusCode, 201);
  assert.equal(JSON.parse(issued.body).callId, "k-1");

  const report = { outcome: "succeeded", httpStatus: 200 };
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-tokens/k-1/result", report)).statusCode, 200);
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-requests/r-1/token", {})).statusCode, 201);
  assert.equal((await call(repo, "POST", "/v1/teams/t-1/approval-requests/r-1/token")).statusCode, 201);

  assert.deepEqual(repo.calls, [
    { method: "issueApprovalToken", args: ["t-1", ask] },
    { method: "reportApprovalTokenResult", args: ["t-1", "k-1", report] },
    { method: "takeApprovedRequestToken", args: ["t-1", "r-1"] },
    { method: "takeApprovedRequestToken", args: ["t-1", "r-1"] },
  ]);
});
