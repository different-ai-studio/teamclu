import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";

const TEAM = "11111111-1111-1111-1111-111111111111";
const MEM_ID = "22222222-2222-2222-2222-222222222222";
const CAND_ID = "33333333-3333-3333-3333-333333333333";

function stubRepository(etag = '"memcore-abc123"') {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "getTeamCoreMemory") {
          return async (_teamId: string, q: any) => ({
            notModified: q?.ifNoneMatch === etag,
            etag,
            body: {
              teamId: TEAM,
              etag,
              text: "- [规则] 测试规则",
              tokenCount: 12,
              pinnedTokenUsage: 12,
              tokenBudget: 1500,
              totalActiveCount: 1,
              items: [],
            },
          });
        }
        if (prop === "proposeTeamMemory") {
          return async () => ({ action: "candidate_created", candidate: { id: CAND_ID } });
        }
        return async () => ({ ok: true });
      },
    },
  );
}

async function call(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
) {
  return handleBusinessApiRequest(
    {
      httpMethod: method,
      path,
      headers: {
        Authorization: "Bearer test",
        "Content-Type": "application/json",
        "X-Request-Id": "req_memories",
        ...extraHeaders,
      },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
    },
    { createRepository: () => stubRepository() },
  );
}

describe("team memory routes registration & ETag behavior", () => {
  const routes: Array<[string, string, Record<string, unknown>?]> = [
    ["POST", `/v1/teams/${TEAM}/memories/propose`, { content: "发版前必须同步测试群" }],
    ["GET", `/v1/teams/${TEAM}/memories/candidates`],
    ["POST", `/v1/teams/${TEAM}/memories/candidates/${CAND_ID}/approve`, {}],
    ["POST", `/v1/teams/${TEAM}/memories/candidates/${CAND_ID}/reject`],
    ["GET", `/v1/teams/${TEAM}/memories/core`],
    ["POST", `/v1/teams/${TEAM}/memories/recall`, { query: "发版" }],
    ["POST", `/v1/teams/${TEAM}/memories/citations`, { memoryIds: [MEM_ID] }],
    ["GET", `/v1/teams/${TEAM}/memories`],
    ["POST", `/v1/teams/${TEAM}/memories`, { content: "手工新建团队规则" }],
    ["GET", `/v1/teams/${TEAM}/memories/${MEM_ID}`],
    ["PATCH", `/v1/teams/${TEAM}/memories/${MEM_ID}`, { pinned: true }],
    ["DELETE", `/v1/teams/${TEAM}/memories/${MEM_ID}`],
  ];

  for (const [method, path, body] of routes) {
    test(`${method} ${path.replace(TEAM, ":teamId")}`, async () => {
      const response = await call(method, path, body);
      assert.ok(
        !String(response.body ?? "").includes("Route not found"),
        `${method} ${path} is not registered`,
      );
      assert.ok(response.statusCode < 400, `unexpected status ${response.statusCode}`);
    });
  }

  test("GET /memories/core sets ETag and honors If-None-Match with 304", async () => {
    const first = await call("GET", `/v1/teams/${TEAM}/memories/core`);
    assert.equal(first.statusCode, 200);
    const etag = first.headers?.etag ?? first.headers?.ETag;
    assert.equal(etag, '"memcore-abc123"');

    const second = await call(
      "GET",
      `/v1/teams/${TEAM}/memories/core`,
      undefined,
      { "If-None-Match": '"memcore-abc123"' },
    );
    assert.equal(second.statusCode, 304);
  });
});
