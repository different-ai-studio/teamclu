/**
 * Upload and delete refuse a writers-rule prefix the caller can still read.
 * Manifest and download are not on this path: a write denial must not become
 * a visibility denial, or the file would stop arriving.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetSyncAclCache } from "../src/lib/sync-acl.js";
import { handleSyncDelete, handleSyncUploadPrepare } from "../src/lib/sync-handlers.js";

function writersClient(grants: { acl_id: string; permissions?: string }[] = []) {
  const inserted: any[] = [];
  const supabase = {
    inserted,
    from(table: string) {
      return {
        select() {
          return {
            eq() {
              if (table === "amuxc_path_acl") {
                return Promise.resolve({
                  data: [{ id: "acl-1", path_prefix: "documents/handbook/", enforcement: "writers" }],
                  error: null,
                });
              }
              if (table === "amuxc_path_acl_grants") {
                return Promise.resolve({ data: grants, error: null });
              }
              return Promise.resolve({ data: [], error: null });
            },
            in() {
              return Promise.resolve({ data: [], error: null });
            },
          };
        },
        insert(row: any) {
          inserted.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  return supabase;
}

const caller = { userId: "user-1", teamId: "team-1", actorId: "actor-alice" };

beforeEach(() => {
  resetSyncAclCache();
});

test("upload is refused with write_denied and the read is not hidden", async () => {
  const supabase = writersClient();
  const res = await handleSyncUploadPrepare(
    caller,
    {
      path: "documents/handbook/policy.md",
      parentVersion: 1,
      contentHash: "abc",
      size: 4,
    },
    { supabase, nowMs: () => 1 },
  );
  assert.equal(res.statusCode, 403);
  const body = JSON.parse(res.body);
  assert.equal(body.code, "WriteDenied");
  assert.equal(body.reason, "write_denied");
  assert.equal(body.pathPrefix, "documents/handbook/");
  assert.ok(!/lock|protected/i.test(res.body));
  assert.equal(supabase.inserted[0].action, "upload");
  assert.equal(supabase.inserted[0].allowed, false);
  assert.equal(supabase.inserted[0].reason, "write_denied");
});

test("delete is refused the same way", async () => {
  const supabase = writersClient();
  const res = await handleSyncDelete(
    caller,
    { path: "documents/handbook/policy.md", parentVersion: 2 },
    { supabase, nowMs: () => 2 },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(JSON.parse(res.body).code, "WriteDenied");
  assert.equal(supabase.inserted[0].action, "delete");
  assert.equal(supabase.inserted[0].reason, "write_denied");
});

test("a visibility denial stays PathForbidden and is not reported as a write refusal", async () => {
  const inserted: any[] = [];
  const supabase = {
    inserted,
    from(table: string) {
      return {
        select() {
          return {
            eq() {
              if (table === "amuxc_path_acl") {
                return Promise.resolve({
                  data: [{ id: "acl-1", path_prefix: "knowledge/hr/", enforcement: "visibility" }],
                  error: null,
                });
              }
              return Promise.resolve({ data: [], error: null });
            },
            in() {
              return Promise.resolve({ data: [], error: null });
            },
          };
        },
        insert(row: any) {
          inserted.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  const res = await handleSyncUploadPrepare(
    caller,
    { path: "knowledge/hr/salary.md", parentVersion: 1, contentHash: "abc", size: 4 },
    { supabase, nowMs: () => 4 },
  );
  assert.equal(JSON.parse(res.body).code, "PathForbidden");
  assert.equal(supabase.inserted[0].reason, "visibility_denied");
});
