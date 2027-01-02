import { test } from "node:test";
import assert from "node:assert/strict";
import { makeKnowledgeAclRepo } from "../src/lib/supabase-repo/knowledge-acl.js";

type Answer = { data?: any; count?: number; error?: any };

function repoWith(answer: (call: { table: string; op: string }) => Answer) {
  const admin = {
    from(table: string) {
      let op = "select";
      const result = async () => ({ data: null, error: null, ...answer({ table, op }) });
      const b: any = {
        then: (resolve: any, reject: any) => result().then(resolve, reject),
        maybeSingle: result,
        range: result,
      };
      for (const name of ["select", "eq", "in", "like", "order"]) b[name] = () => b;
      b.update = () => {
        op = "update";
        return b;
      };
      return b;
    },
  };
  return makeKnowledgeAclRepo({
    supabase: { rpc: async () => ({ data: "owner", error: null }) },
    serviceRoleClient: async () => admin,
    resolveCallerActorForTeam: async () => ({ id: "actor-1" }),
  });
}

test("a rule update the database refused is reported, not returned as done", async () => {
  const repo = repoWith(({ table, op }) => {
    if (table !== "amuxc_path_acl") return { data: [], count: 0 };
    if (op === "update") return { error: { message: "write failed" } };
    return { data: { id: "rule-1", path_prefix: "knowledge/hr/", enforcement: "writers" } };
  });
  await assert.rejects(
    repo.updateKnowledgeAcl("team-1", "rule-1", { enforcement: "visibility" }),
    (e: any) => e.message === "write failed",
  );
});

test("the impact preview counts the folder itself, not names its wildcard would match", async () => {
  const repo = repoWith(({ table }) =>
    table === "amuxc_files"
      ? {
          count: 3,
          data: [
            { id: "1", path: "knowledge/a_b/x.md" },
            { id: "2", path: "knowledge/axb/y.md" },
            { id: "3", path: "knowledge/axb/z.md" },
          ],
        }
      : { data: [] },
  );
  const preview = await repo.previewKnowledgeAcl("team-1", { pathPrefix: "knowledge/a_b/" });
  assert.equal(preview.affectedFiles, 1);
});
