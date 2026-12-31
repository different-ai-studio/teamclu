import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";

const TEAM = "11111111-1111-1111-1111-111111111111";

function stubRepository() {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "prepareWikiMaintainerCheckpoint") {
          return async () => ({
            sha256: "",
            size: 0,
          });
        }
        if (
          prop === "pruneWikiMaintainerCheckpoints" ||
          prop === "sweepWikiMaintainerUploads"
        ) {
          return async () => [];
        }
        return async () => ({ stage: "idle", generation: 0 });
      },
    },
  );
}

async function call(method: string, path: string, body: Record<string, unknown> = {}) {
  return handleBusinessApiRequest(
    {
      httpMethod: method,
      path,
      headers: {
        Authorization: "Bearer test",
        "Content-Type": "application/json",
        "X-Request-Id": "req_wiki_maintainer",
      },
      body: method === "GET" ? undefined : JSON.stringify(body),
    },
    { createRepository: () => stubRepository() },
  );
}

describe("wiki maintainer phase-one routes are registered", () => {
  const routes: Array<[string, string, Record<string, unknown>?]> = [
    ["GET", `/v1/teams/${TEAM}/wiki-maintainer`],
    ["PUT", `/v1/teams/${TEAM}/wiki-maintainer/config`, { expectedVersion: 0, config: {} }],
    [
      "POST",
      `/v1/teams/${TEAM}/wiki-maintainer/checkpoints/prepare`,
      { expectedGeneration: 0, sha256: "a".repeat(64), size: 1 },
    ],
    ["POST", `/v1/teams/${TEAM}/wiki-maintainer/checkpoints/complete`, {}],
    ["GET", `/v1/teams/${TEAM}/wiki-maintainer/checkpoints/latest/download`],
    ["GET", `/v1/teams/${TEAM}/wiki-maintainer/checkpoints/2/download`],
    ["POST", `/v1/teams/${TEAM}/wiki-maintainer/publish/begin`, {}],
    ["POST", `/v1/teams/${TEAM}/wiki-maintainer/publish/complete`, {}],
    ["POST", `/v1/teams/${TEAM}/wiki-maintainer/publish/recover`, {}],
  ];

  for (const [method, path, body] of routes) {
    test(`${method} ${path.replace(TEAM, ":teamId")}`, async () => {
      const response = await call(method, path, body);
      assert.ok(
        !String(response.body ?? "").includes("Route not found"),
        `${method} ${path} is not registered`,
      );
    });
  }
});

describe("checkpoint cleanup never fails the request it follows", () => {
  const body = { expectedGeneration: 0, sha256: "a".repeat(64), size: 1 };

  // Signs uploads and finds nothing stored; every delete fails.
  async function prepareWith(sweep: () => Promise<string[]>) {
    const deletes: string[] = [];
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "DELETE") {
        deletes.push(req.url ?? "");
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "storage down" }));
      } else if (req.url?.includes("/upload/sign/")) {
        res.end(JSON.stringify({ url: "/object/upload/sign/x?token=t" }));
      } else {
        res.end("[]");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.SUPABASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
    const repository = {
      prepareWikiMaintainerCheckpoint: async () => ({ sha256: body.sha256, size: 1 }),
      recordWikiMaintainerUpload: async () => undefined,
      sweepWikiMaintainerUploads: sweep,
    };
    try {
      const response = await handleBusinessApiRequest(
        {
          httpMethod: "POST",
          path: `/v1/teams/${TEAM}/wiki-maintainer/checkpoints/prepare`,
          headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        { createRepository: () => repository },
      );
      return { response, deletes };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  test("a failing sweep", async () => {
    const { response } = await prepareWith(async () => {
      throw new Error("Request-URI Too Large");
    });
    assert.equal(response.statusCode, 200, String(response.body));
  });

  test("a failing object delete does not stop the next one", async () => {
    const { response, deletes } = await prepareWith(async () => ["one.zip", "two.zip"]);
    assert.equal(response.statusCode, 200, String(response.body));
    assert.equal(deletes.length, 2);
  });
});
