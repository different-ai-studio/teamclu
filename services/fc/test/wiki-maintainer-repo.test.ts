import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertCheckpointManifest,
  assertExpectedGeneration,
  hashPublishToken,
  makeWikiMaintainerRepo,
  parseWikiConfigWrite,
} from "../src/lib/supabase-repo/wiki-maintainer.js";

test("wiki checkpoint CAS rejects a stale expected generation", () => {
  assert.throws(
    () => assertExpectedGeneration(7, 6),
    (error: any) =>
      error?.statusCode === 409 &&
      error?.code === "checkpoint_conflict" &&
      error?.details?.currentGeneration === 7,
  );
});

test("wiki config write requires an explicit non-negative version", () => {
  assert.throws(
    () => parseWikiConfigWrite({ config: {} }),
    /expectedVersion/,
  );
  assert.deepEqual(parseWikiConfigWrite({ expectedVersion: 0, config: { sources: [] } }), {
    expectedVersion: 0,
    config: { sources: [] },
  });
});

test("publish tokens are stored as hashes", () => {
  assert.equal(
    hashPublishToken("publish-secret"),
    "ba509c407b1569c6f2ad3762bd3c13a8868e3d5f63156f8138754b92dece0be5",
  );
  assert.notEqual(hashPublishToken("publish-secret"), "publish-secret");
});

test("ready checkpoint manifests bind the CAS generation and publish target", () => {
  const teamId = "11111111-1111-1111-1111-111111111111";
  const manifest = {
    schemaVersion: 1,
    teamId,
    parentGeneration: 2,
    generation: 3,
    configVersion: 4,
    readyToPublish: true,
    wikiHead: "a".repeat(40),
    targetCommit: "a".repeat(40),
    targetTreeHash: "b".repeat(64),
    baseTreeHash: null,
  };
  assert.equal(
    assertCheckpointManifest(teamId, {
      expectedGeneration: 2,
      configVersion: 4,
      manifest,
    }),
    manifest,
  );
  assert.throws(
    () =>
      assertCheckpointManifest(teamId, {
        expectedGeneration: 1,
        configVersion: 4,
        manifest,
      }),
    /metadata does not match/,
  );
});

/** Serves two tables and records every delete's `in` list. */
function cleanupRepo(tables: Record<string, any[]>, deleteError: (call: number) => any = () => null) {
  const deletes: Array<{ column: string; values: any[] }> = [];
  const db = {
    from(table: string) {
      let deleting = false;
      const b: any = {
        select: () => b,
        eq: () => b,
        lt: () => b,
        maybeSingle: async () => ({ data: null, error: null }),
        delete: () => {
          deleting = true;
          return b;
        },
        in: (column: string, values: any[]) => {
          assert.ok(deleting);
          deletes.push({ column, values });
          return Promise.resolve({ error: deleteError(deletes.length) });
        },
        then: (resolve: any, reject: any) =>
          Promise.resolve({ data: tables[table] ?? [], error: null }).then(resolve, reject),
      };
      return b;
    },
  };
  const repo = makeWikiMaintainerRepo({
    supabase: { rpc: async () => ({ data: "owner", error: null }) },
    serviceRoleClient: async () => db,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
  } as any);
  return { repo, deletes };
}

const objectKey = (n: number) =>
  `wiki-maintainer/teams/11111111-1111-1111-1111-111111111111/checkpoints/sha256/ab/${String(n).padStart(64, "0")}.zip`;

test("checkpoint cleanup keeps every delete under the gateway's URL limit", async () => {
  const uploads = Array.from({ length: 130 }, (_, n) => ({ object_key: objectKey(n) }));
  const sweep = cleanupRepo({ wiki_maintainer_uploads: uploads });
  assert.deepEqual(
    await sweep.repo.sweepWikiMaintainerUploads("team-1"),
    uploads.map((row) => row.object_key),
  );

  const checkpoints = Array.from({ length: 451 }, (_, n) => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    generation: n + 1,
    object_key: objectKey(n),
    manifest: { baseline: n === 450 },
  }));
  const prune = cleanupRepo({ wiki_maintainer_checkpoints: checkpoints });
  assert.equal((await prune.repo.pruneWikiMaintainerCheckpoints("team-1")).length, 450);

  for (const { values } of [...sweep.deletes, ...prune.deletes]) {
    const url = new URL("http://kong/rest/v1/table");
    url.searchParams.set("id", `in.(${values.join(",")})`);
    assert.ok(url.toString().length < 6000, `${url.toString().length} characters`);
  }
});

test("a cleanup that fails halfway still hands back the objects it unlinked", async () => {
  const uploads = Array.from({ length: 45 }, (_, n) => ({ object_key: objectKey(n) }));
  const half = cleanupRepo({ wiki_maintainer_uploads: uploads }, (call) => (call === 2 ? { message: "down" } : null));
  assert.equal((await half.repo.sweepWikiMaintainerUploads("team-1")).length, 20);
  const none = cleanupRepo({ wiki_maintainer_uploads: uploads }, () => ({ message: "down" }));
  await assert.rejects(none.repo.sweepWikiMaintainerUploads("team-1"), (e: any) => e.message === "down");
});
