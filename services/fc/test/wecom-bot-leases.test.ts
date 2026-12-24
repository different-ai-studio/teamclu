import { test } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import { ApiError } from "../src/lib/http-utils.js";

function fakeRepo(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string, result: unknown = null) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(result);
    };
  return {
    calls,
    listWecomBotLeases: record("listWecomBotLeases", []),
    getWecomBotLease: record("getWecomBotLease", {
      botId: "bot-1",
      live: false,
      heldByThisDevice: false,
    }),
    claimWecomBotLease: record("claimWecomBotLease", {
      botId: "bot-1",
      claimed: true,
      heldByThisDevice: true,
      agentActorId: "agent-a",
      deviceId: "device-a",
    }),
    heartbeatWecomBotLeases: record("heartbeatWecomBotLeases", []),
    releaseWecomBotLease: record("releaseWecomBotLease"),
    ...overrides,
  };
}

function request(overrides: Record<string, unknown>, repo: unknown) {
  return handleBusinessApiRequest(
    {
      headers: { Authorization: "Bearer caller-token" },
      ...overrides,
    } as never,
    { createRepository: () => repo } as never,
  );
}

test("GET /v1/teams/:id/wecom/bot-leases lists holders", async () => {
  const repo = fakeRepo({
    listWecomBotLeases: async () => [
      {
        botId: "bot-1",
        agentActorId: "agent-a",
        agentDisplayName: "Agent A",
        deviceId: "device-a",
        live: true,
      },
    ],
  });
  const res = await request(
    { httpMethod: "GET", path: "/v1/teams/team-1/wecom/bot-leases" },
    repo,
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].botId, "bot-1");
  assert.equal(body.items[0].agentDisplayName, "Agent A");
});

test("PUT claim without force is forwarded", async () => {
  const repo = fakeRepo();
  const res = await request(
    {
      httpMethod: "PUT",
      path: "/v1/teams/team-1/wecom/bot-leases/bot-1",
      body: JSON.stringify({ deviceId: "device-b", force: false }),
    },
    repo,
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(repo.calls[0], {
    method: "claimWecomBotLease",
    args: ["team-1", "bot-1", { deviceId: "device-b", force: false }],
  });
});

test("PUT claim conflict surfaces 409", async () => {
  const repo = fakeRepo({
    claimWecomBotLease: async () => {
      throw new ApiError(409, "conflict", "WeCom bot bot-1 is already served by Agent A", {
        details: {
          botId: "bot-1",
          agentActorId: "agent-a",
          agentDisplayName: "Agent A",
          deviceId: "device-a",
        },
      });
    },
  });
  const res = await request(
    {
      httpMethod: "PUT",
      path: "/v1/teams/team-1/wecom/bot-leases/bot-1",
      body: JSON.stringify({ deviceId: "device-b" }),
    },
    repo,
  );
  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.error.code, "conflict");
  assert.equal(body.error.details.agentDisplayName, "Agent A");
});

test("PUT claim with force is forwarded", async () => {
  const repo = fakeRepo();
  const res = await request(
    {
      httpMethod: "PUT",
      path: "/v1/teams/team-1/wecom/bot-leases/bot-1",
      body: JSON.stringify({ deviceId: "device-b", force: true }),
    },
    repo,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(
    ((repo.calls[0] as { args: unknown[] }).args[2] as { force?: boolean }).force,
    true,
  );
});

test("POST heartbeat renews this device's leases", async () => {
  const repo = fakeRepo({
    heartbeatWecomBotLeases: async () => [
      { botId: "bot-1", heldByThisDevice: true, live: true },
    ],
  });
  const res = await request(
    {
      httpMethod: "POST",
      path: "/v1/teams/team-1/wecom/bot-leases/heartbeat",
      body: JSON.stringify({ deviceId: "device-a", botIds: ["bot-1"] }),
    },
    repo,
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.items[0].heldByThisDevice, true);
});

test("DELETE releases the caller's lease", async () => {
  const repo = fakeRepo();
  const res = await request(
    {
      httpMethod: "DELETE",
      path: "/v1/teams/team-1/wecom/bot-leases/bot-1",
      body: JSON.stringify({ deviceId: "device-a" }),
    },
    repo,
  );
  assert.equal(res.statusCode, 204);
  assert.deepEqual(repo.calls[0], {
    method: "releaseWecomBotLease",
    args: ["team-1", "bot-1", { deviceId: "device-a" }],
  });
});
