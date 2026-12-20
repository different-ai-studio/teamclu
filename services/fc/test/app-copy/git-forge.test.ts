import assert from "node:assert/strict";
import { test } from "node:test";
import { makeGitCopyForge } from "../../src/lib/forge/index.js";
import { appRepoName, GITEA_AUTH_KIND, giteaOrgName } from "../../src/lib/forge/gitea/client.js";

const appId = "00000000-0000-0000-0000-000000000001";
const orgId = "00000000-0000-0000-0000-000000000002";
const jobId = "00000000-0000-0000-0000-000000000003";
const owner = giteaOrgName(orgId);
const repo = appRepoName(appId);
const config = { url: "https://forge.example.invalid", owner: "legacy", token: "fixture" };

test("pins only the authorized managed repo on the configured host", async () => {
  const calls: string[] = [];
  const forge = makeGitCopyForge(config, { fetch: async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(init?.method ?? "GET", "GET");
    return Response.json(String(url).includes("/branches/")
      ? { commit: { id: "1".repeat(40) } }
      : { id: 1, name: repo, private: true, default_branch: "main" });
  } });
  const source = { appId, orgId, gitAuthKind: GITEA_AUTH_KIND, gitRemoteUrl: `git@other-host:${owner}/${repo}.git` };
  assert.deepEqual(await forge.pinSource(source), { defaultBranch: "main", commitSha: "1".repeat(40) });
  await assert.rejects(() => forge.pinSource({ ...source, gitRemoteUrl: `git@other-host:unrelated/${repo}.git` }));
  assert.ok(calls.every(url => url.startsWith(`${config.url}/api/v1/repos/${owner}/${repo}`)));
});

test("cleans only a private repository bearing this exact copy job marker", async () => {
  const calls: string[] = [];
  let description = "someone else's repository";
  const forge = makeGitCopyForge(config, { fetch: async (_url, init) => {
    const method = init?.method ?? "GET";
    calls.push(method);
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: 1, name: repo, private: true, description });
  } });
  const target = { appId, orgId, jobId, owner };
  await assert.rejects(() => forge.cleanup(target), { code: "app_copy_target_conflict" });
  assert.deepEqual(calls, ["GET"]);
  description = `TeamClu app copy job ${jobId}`;
  await forge.cleanup(target);
  assert.deepEqual(calls, ["GET", "GET", "DELETE"]);
});
