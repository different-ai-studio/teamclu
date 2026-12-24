/**
 * A team at its ceiling answers 422 QuotaExceeded with kind, used and limit.
 * The sentence stays: daemons already in the field parse it.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetSyncAclCache } from "../src/lib/sync-acl.js";
import { resetQuotaCache } from "../src/lib/sync-guards.js";
import {
  handleSyncUploadPrepare,
  handleSyncUploadPrepareBatch,
} from "../src/lib/sync-handlers.js";

const caller = { userId: "user-1", teamId: "team-1", actorId: "actor-alice" };

function openAcl() {
  return {
    from() {
      return {
        select() {
          return {
            eq() {
              return Promise.resolve({ data: [], error: null });
            },
          };
        },
      };
    },
  };
}

beforeEach(() => {
  resetSyncAclCache();
  resetQuotaCache();
});

test("a byte ceiling names bytes, the live sum, and the limit", async () => {
  const limit = 2 * 1024 ** 3;
  const used = limit + 1905;
  const res = await handleSyncUploadPrepare(
    caller,
    {
      path: "knowledge/daily.md",
      parentVersion: 0,
      contentHash: "abc",
      size: 5057,
    },
    {
      supabase: openAcl(),
      countLiveFiles: async () => 1,
      sumLiveBytes: async () => used,
    },
  );
  assert.equal(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.equal(body.code, "QuotaExceeded");
  assert.equal(body.kind, "bytes");
  assert.equal(body.used, used);
  assert.equal(body.limit, limit);
  assert.match(body.error, /byte limit \(2147485553 \+ 5057 of 2147483648\)/);
});

test("a file ceiling is not reported as bytes", async () => {
  const res = await handleSyncUploadPrepare(
    caller,
    {
      path: "knowledge/daily.md",
      parentVersion: 1,
      contentHash: "abc",
      size: 12,
    },
    {
      supabase: openAcl(),
      countLiveFiles: async () => 50_000,
      sumLiveBytes: async () => 0,
    },
  );
  assert.equal(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.equal(body.code, "QuotaExceeded");
  assert.equal(body.kind, "files");
  assert.equal(body.used, 50_000);
  assert.equal(body.limit, 50_000);
  assert.match(body.error, /file limit \(50000 of 50000\)/);
});

test("prepare-batch stops later items once the byte ceiling is crossed", async () => {
  const limit = 2 * 1024 ** 3;
  const res = await handleSyncUploadPrepareBatch(
    caller,
    {
      items: [
        {
          path: "knowledge/a.md",
          parentVersion: 0,
          contentHash: "abc",
          size: 100,
        },
        {
          path: "knowledge/b.md",
          parentVersion: 0,
          contentHash: "def",
          size: 100,
        },
      ],
    },
    {
      supabase: openAcl(),
      countLiveFiles: async () => 1,
      sumLiveBytes: async () => limit,
    },
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.results.length, 2);
  for (const item of body.results) {
    assert.equal(item.ok, false);
    assert.equal(item.status, 422);
    assert.equal(item.code, "QuotaExceeded");
    assert.equal(item.kind, "bytes");
    assert.equal(item.limit, limit);
  }
});
