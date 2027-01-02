import { test } from "node:test";
import assert from "node:assert/strict";
import { findPlatformUserId } from "../../src/lib/approvals/platform-user.js";

const client = (user: unknown, error: unknown = null) => ({
  auth: { admin: { getUserById: async () => ({ data: { user }, error }) } },
});

test("a member's user id needs no email", async () => {
  assert.equal(await findPlatformUserId(client({ email: "x@teamclu.wecom" }), "u-1"), "u-1");
  assert.equal(await findPlatformUserId(client({ phone: "8613800000000" }), "u-1"), "u-1");
});

test("deleted and shared support accounts have no usable id", async () => {
  assert.equal(await findPlatformUserId(client({ deleted_at: "2026-12-01" }), "u-1"), null);
  assert.equal(await findPlatformUserId(client({ app_metadata: { teamclu_support: true } }), "u-1"), null);
  assert.equal(await findPlatformUserId(client({ email: "support-o@teamclu.support" }), "u-1"), null);
  assert.equal(await findPlatformUserId(client(null, { status: 404 }), "u-1"), null);
});

test("an outage of the auth service is an error", async () => {
  await assert.rejects(findPlatformUserId(client(null, { status: 500 }), "u-1"));
});
