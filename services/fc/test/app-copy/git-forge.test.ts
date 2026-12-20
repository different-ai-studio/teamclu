import assert from "node:assert/strict";
import { test } from "node:test";
import { makeGitCopyForge } from "../../src/lib/forge/index.js";
import { appRepoName, GITEA_AUTH_KIND, giteaOrgName } from "../../src/lib/forge/gitea/client.js";

const appId = "00000000-0000-0000-0000-000000000001";
const orgId = "00000000-0000-0000-0000-000000000002";
const jobId = "00000000-0000-0000-0000-000000000003";
const owner = giteaOrgName(orgId);
const repo = appRepoName(appId);
const sourceReadToken = "fixture-reader";
const config = { url: "https://forge.example.invalid", owner: "legacy", token: "fixture" };

test("pins only the authorized managed repo on the configured host", async () => {
  const calls: string[] = [];
  const forge = makeGitCopyForge(config, { sourceReadToken, fetch: async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), `token ${sourceReadToken}`);
    assert.equal(init?.method ?? "GET", "GET");
    return Response.json(String(url).includes("/branches/")
      ? { commit: { id: "1".repeat(40) } }
      : { id: 1, name: repo, private: true, default_branch: "main", permissions: { pull: true, push: false, admin: false } });
  } });
  const source = { appId, orgId, gitAuthKind: GITEA_AUTH_KIND, gitRemoteUrl: `git@other-host:${owner}/${repo}.git` };
  assert.deepEqual(await forge.pinSource(source), { defaultBranch: "main", commitSha: "1".repeat(40) });
  await assert.rejects(() => forge.pinSource({ ...source, gitRemoteUrl: `git@other-host:unrelated/${repo}.git` }));
  assert.ok(calls.every(url => url.startsWith(`${config.url}/api/v1/repos/${owner}/${repo}`)));
});

test("cleans only a private repository bearing this exact copy job marker", async () => {
  const calls: string[] = [];
  let description = "someone else's repository";
  const forge = makeGitCopyForge(config, { sourceReadToken, fetch: async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `token ${config.token}`);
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

test("refuses a missing, reused, or privileged source credential before pinning Git", async () => {
  assert.throws(() => makeGitCopyForge(config, { sourceReadToken: "" }), { code: "app_copy_source_reader_unavailable" });
  assert.throws(() => makeGitCopyForge(config, { sourceReadToken: config.token }), { code: "app_copy_source_reader_unavailable" });

  for (const permissions of [undefined, { pull: true, push: true, admin: false }, { pull: true, push: false, admin: true }]) {
    const calls: string[] = [];
    const forge = makeGitCopyForge(config, { sourceReadToken, fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), `token ${sourceReadToken}`);
      return Response.json({ name: repo, private: true, default_branch: "main", permissions });
    } });
    const source = { appId, orgId, gitAuthKind: GITEA_AUTH_KIND, gitRemoteUrl: `git@other-host:${owner}/${repo}.git` };
    const target = { appId: "00000000-0000-0000-0000-000000000004", orgId, jobId, owner };
    await assert.rejects(() => forge.pinSource(source), { code: "app_copy_source_reader_unavailable" });
    await assert.rejects(() => forge.inspectSource(source, "1".repeat(40)), { code: "app_copy_source_reader_unavailable" });
    await assert.rejects(() => forge.transfer(source, "1".repeat(40), target, "2".repeat(40)), { code: "app_copy_source_reader_unavailable" });
    assert.ok(calls.every(url => url === `${config.url}/api/v1/repos/${owner}/${repo}`));
  }
});

test("waits for the owned target repository to become readable in Gitea REST", async () => {
  let empty = true;
  let branch = "1".repeat(40);
  const target = {appId, orgId, jobId, owner};
  const forge = makeGitCopyForge(config, {sourceReadToken, fetch: async (url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `token ${config.token}`);
    if (String(url).endsWith("/branches/main")) return Response.json({commit: {id:branch}});
    return Response.json({name:repo, private:true, empty, default_branch:"main", description:`TeamClu app copy job ${jobId}`});
  }});
  await assert.rejects(() => forge.verifyTarget(target, branch), {code:"app_copy_git_unavailable"});
  empty = false;
  await forge.verifyTarget(target, branch);
  branch = "2".repeat(40);
  await assert.rejects(() => forge.verifyTarget(target, "1".repeat(40)), {code:"app_copy_target_conflict"});
});
