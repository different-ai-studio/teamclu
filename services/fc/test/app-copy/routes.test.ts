import test from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../../src/lib/business-api.js";
import { makeTeamCluAppsRepo } from "../../src/lib/teamclu-apps/repo.js";
import { noTeamCluForge } from "../../src/lib/teamclu-apps/forge.js";
import { ApiError } from "../../src/lib/http-utils.js";

const source = "00000000-0000-0000-0000-000000000001";
const team = "00000000-0000-0000-0000-000000000002";
const job = "00000000-0000-0000-0000-000000000003";
const cursor = "00000000-0000-0000-0000-000000000004";
const base = `/v1/apps/${source}`;
const queued = { id: job, status: "queued", stage: "queued" };
const input = { targetTeamId: team, name: "Team copy", sharedContentConfirmed: true };

function request(
  path: string,
  repo: object,
  options: { body?: object; key?: string; enabled?: boolean | null; cursor?: string; authenticated?: boolean } = {},
) {
  return handleBusinessApiRequest({
    httpMethod: options.body ? "POST" : "GET",
    path: base + path,
    headers: {
      ...(options.authenticated !== false ? { Authorization: "Bearer user" } : {}),
      "Content-Type": "application/json",
      ...(options.key === undefined ? {} : { "Idempotency-Key": options.key }),
    },
    queryStringParameters: options.cursor ? { cursor: options.cursor } : {},
    body: options.body && JSON.stringify(options.body),
  }, { createRepository: () => repo, appCopyAvailable: options.enabled === null ? undefined : () => options.enabled !== false });
}

test("copy targets use the cursor and authenticated repository", async () => {
  const page = { items: [{ id: team, name: "Target" }], nextCursor: team };
  const result = await request("/copy-targets", {
    listAppCopyTargets(app: string, input: { cursor: string | null; limit: number }) {
      assert.equal(app, source);
      assert.equal(input.cursor, cursor);
      assert.ok(input.limit > 0);
      return page;
    },
  }, { cursor });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), page);
});

test("copy rejects malformed cursors, idempotency keys and unconfirmed requests", async () => {
  const fail = () => assert.fail("repository called with invalid input");
  const repo = { startAppCopy: fail, listAppCopyTargets: fail };
  assert.equal((await request("/copy-targets", repo, { cursor: "bad" })).statusCode, 400);
  for (const key of [undefined, "", "invalid key", "x".repeat(129)]) {
    assert.equal((await request("/copies", repo, { body: input, key })).statusCode, 400);
  }
  assert.equal((await request("/copies", repo, { body: { ...input, sharedContentConfirmed: "true" }, key: "key" })).statusCode, 400);
});

test("copy uses 202 and forwards only the confirmed request fields", async () => {
  const result = await request("/copies", {
    startAppCopy(app: string, args: object) {
      assert.equal(app, source);
      assert.deepEqual(args, { ...input, idempotencyKey: "key" });
      return queued;
    },
  }, { key: "key", body: { ...input, sourceAppId: team, userId: team, idempotencyKey: "spoofed" } });
  assert.equal(result.statusCode, 202);
  assert.deepEqual(JSON.parse(result.body), queued);
});

test("copy enqueue fails closed and status remains readable when enqueue is paused", async () => {
  const repo = {
    startAppCopy: () => assert.fail("enqueue ran without a worker"),
    getAppCopy: () => queued,
  };
  assert.equal((await request("/copies", repo, { body: input, key: "key", enabled: null })).statusCode, 503);
  assert.equal((await request(`/copies/${job}`, repo, { enabled: false })).statusCode, 200);
});

test("copy preserves authorization, status isolation, and idempotency response codes", async () => {
  const repo = {
    listAppCopyTargets() { throw new ApiError(404, "app_copy_source_not_found", "Source app not found."); },
    getAppCopy: () => null,
  };
  assert.equal((await request("/copy-targets", repo, { authenticated: false })).statusCode, 401);
  assert.equal((await request("/copy-targets", repo)).statusCode, 404);
  assert.equal((await request(`/copies/${job}`, repo)).statusCode, 404);
  for (const status of [403, 409]) {
    const result = await request("/copies", {
      startAppCopy() { throw new ApiError(status, "app_copy_rejected", "Copy request rejected."); },
    }, { body: input, key: "key" });
    assert.equal(result.statusCode, status);
  }
});

test("the TeamClu repository scopes SQL to the caller and publishes the public copy view", async () => {
  const callerId = "00000000-0000-0000-0000-000000000005";
  const targetAppId = "00000000-0000-0000-0000-000000000006";
  const internalRow = {
    id: job,
    user_id: callerId,
    source_app_id: source,
    target_team_id: team,
    target_org_id: "internal-org",
    target_app_id: targetAppId,
    resources: { snapshotRef: "internal-ref" },
    lease_token: "internal-lease",
    status: "queued",
    stage: "queued",
  };
  let allowed = true;
  const serviceRoleClient = async () => ({
    async rpc(method: string, args: Record<string, unknown>) {
      assert.equal(args.p_user, callerId);
      assert.equal(args.p_app, source);
      assert.equal(args.p_team, team);
      if (method === "app_copy_enqueue") {
        assert.equal(args.p_key, "trusted-header");
        assert.equal(args.p_name, input.name);
        return { data: internalRow, error: null };
      }
      assert.equal(method, "app_copy_authorized");
      return { data: allowed, error: null };
    },
    from: (table: string) => {
      assert.equal(table, "app_copy_jobs");
      return {
        select: () => ({
          eq: (column: string, value: string) => {
            assert.equal(column, "id");
            assert.equal(value, job);
            return { maybeSingle: async () => ({ data: internalRow, error: null }) };
          },
        }),
      };
    },
  });
  const repo = makeTeamCluAppsRepo({
    serviceRoleClient,
    getCurrentUser: async () => ({ data: { user: { id: callerId } } }),
    supabase: {},
    forge: noTeamCluForge()({ serviceRoleClient }),
  });
  const started = await request("/copies", repo, {
    body: { ...input, userId: team },
    key: "trusted-header",
  });
  assert.equal(started.statusCode, 202);
  assert.deepEqual(JSON.parse(started.body), queued);

  internalRow.status = "succeeded";
  internalRow.stage = "complete";
  const completed = await request(`/copies/${job}`, repo);
  assert.equal(completed.statusCode, 200);
  assert.deepEqual(JSON.parse(completed.body), {
    id: job, status: "succeeded", stage: "complete", targetAppId,
  });

  allowed = false;
  assert.equal((await request(`/copies/${job}`, repo)).statusCode, 404);
});
