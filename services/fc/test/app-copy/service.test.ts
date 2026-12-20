import assert from "node:assert/strict";
import { test } from "node:test";
import { CopyStore } from "../../src/lib/app-copy/store.js";
import { AppCopyService } from "../../src/lib/app-copy/service.js";
import type { CopyRequest } from "../../src/lib/app-copy/contract.js";

const request: CopyRequest = {
  userId: "person", sourceAppId: "source", targetTeamId: "target",
  name: "App copy", idempotencyKey: "test-key", sharedContentConfirmed: true,
};

test("app copy only returns public state to the still authorized requester", async () => {
  const internal = {
    ...request, id: "job", status: "running" as const, stage: "git_ready" as const,
    targetAppId: "reserved", targetWorkspaceId: "workspace", targetOrgId: "org",
    targetActorId: "actor", targetSlug: "app-copy", sourceType: "static", resources: {},
    attempts: 1, leaseToken: "token", leaseUntil: "2099-01-01",
  };
  let authorized = true;
  const service = new AppCopyService({
    async enqueue() { return internal; },
    async get() { return internal; },
    async authorize() { return authorized; },
  });
  assert.deepEqual(await service.start(request), { id: "job", status: "running", stage: "git_ready" });
  assert.deepEqual(await service.status("person", "source", "job"), { id: "job", status: "running", stage: "git_ready" });
  assert.equal(await service.status("other", "source", "job"), null);
  assert.equal(await service.status("person", "other", "job"), null);
  authorized = false;
  assert.equal(await service.status("person", "source", "job"), null);
});

test("app copy rejects unsafe request metadata before enqueuing", async () => {
  const service = new AppCopyService({
    async enqueue() { assert.fail("must not enqueue"); },
    async get() { return null; },
    async authorize() { return false; },
  });
  for (const invalid of [
    { ...request, sharedContentConfirmed: false },
    { ...request, idempotencyKey: "" },
    { ...request, idempotencyKey: "key\n" },
    { ...request, name: " " },
  ] as CopyRequest[]) {
    await assert.rejects(service.start(invalid), { statusCode: 400 });
  }
});

test("both publication slug constraints and enqueue conflicts surface as a name conflict", async () => {
  for (const message of ['duplicate key violates "apps_team_slug_uniq"', 'duplicate key violates "apps_org_slug_uniq"', "app_copy_name_conflict"]) {
    const store = new CopyStore({
      async rpc() { return { data: null, error: { code: "23505", message } }; },
      from() { assert.fail("unexpected read"); },
    });
    await assert.rejects(message === "app_copy_name_conflict" ? store.enqueue(request) : store.publish("job", "lease"),
      { statusCode: 409, code: "app_copy_name_conflict" });
  }
});
