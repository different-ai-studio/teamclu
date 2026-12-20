import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { makeGitCopyForge } from "../../src/lib/forge/index.js";
import { appRepoName, GITEA_AUTH_KIND, giteaOrgName } from "../../src/lib/forge/gitea/client.js";

const url = process.env.APP_COPY_TEST_GITEA_URL;
const tokenFile = process.env.APP_COPY_TEST_GITEA_TOKEN_FILE;
const sourceTokenFile = process.env.APP_COPY_TEST_GITEA_SOURCE_TOKEN_FILE;
const exec = promisify(execFile);

test("real Gitea snapshots reconcile a lost repository creation response and clean only the target", {
  skip: !url || !tokenFile || !sourceTokenFile ? "requires disposable local Gitea with fixture admin and copyreader tokens" : false,
}, async t => {
  const localUrl = new URL(url!);
  assert.match(localUrl.hostname, /^(?:127\.0\.0\.1|localhost|\[::1\])$/);
  const token = (await readFile(tokenFile!, "utf8")).trim();
  const sourceReadToken = (await readFile(sourceTokenFile!, "utf8")).trim();
  const api = (path: string, method: string, body?: unknown) => fetch(new URL(`/api/v1${path}`, localUrl), {
    method,
    headers: { authorization: `token ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const json = async <T = unknown>(result: Promise<Response>): Promise<T> => {
    const response = await result;
    assert.ok(response.ok, `fixture Gitea returned HTTP ${response.status}`);
    return await response.json() as T;
  };

  const source = { appId: randomUUID(), orgId: randomUUID(), gitAuthKind: GITEA_AUTH_KIND, gitRemoteUrl: "" };
  const orgId = randomUUID();
  const sourceOwner = giteaOrgName(source.orgId);
  const targetOwner = giteaOrgName(orgId);
  t.after(async () => {
    await api(`/orgs/${targetOwner}`, "DELETE");
    await api(`/orgs/${sourceOwner}`, "DELETE");
  });
  await json(api("/orgs", "POST", { username: sourceOwner, visibility: "private" }));
  const repo = await json<{ ssh_url: string }>(api(`/orgs/${sourceOwner}/repos`, "POST", {
    name: appRepoName(source.appId), private: true, auto_init: true, default_branch: "main",
  }));
  source.gitRemoteUrl = repo.ssh_url;
  const sourcePath = `/repos/${sourceOwner}/${appRepoName(source.appId)}`;
  const targetPath = `/orgs/${targetOwner}/repos`;
  assert.ok((await api(`${sourcePath}/collaborators/copyreader`, "PUT", { permission: "read" })).ok);
  let ambiguousCreate = false;
  let ambiguousPush = false;
  const unexpectedCredentialUses: string[] = [];
  const proxy = createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (const name of ["authorization", "git-protocol", "content-type"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const sourceRequest = req.url?.startsWith(`/api/v1${sourcePath}`) ||
        req.url?.startsWith(`${sourcePath.replace("/repos", "")}.git/`);
      const expectedToken = sourceRequest ? sourceReadToken : token;
      if (headers.get("authorization") !== `token ${expectedToken}`) unexpectedCredentialUses.push(req.method ?? "");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const response = await fetch(new URL(req.url!, localUrl), {
        method: req.method,
        headers,
        body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
        redirect: "error",
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (req.method === "POST" && req.url?.endsWith("/git-receive-pack") && response.ok && !ambiguousPush) {
        ambiguousPush = true;
        res.destroy();
        return;
      }
      const contentType = response.headers.get("content-type");
      if (contentType) res.setHeader("content-type", contentType);
      res.writeHead(response.status).end(body);
    } catch {
      res.writeHead(502).end();
    }
  });
  const ready = once(proxy, "listening");
  proxy.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  await ready;
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  const forge = makeGitCopyForge({ url: `http://127.0.0.1:${address.port}`, token, owner: sourceOwner }, {
    sourceReadToken,
    accountAuth: true,
    fetch: async (input, init) => {
      const result = await fetch(input, init);
      if (init?.method === "POST" && String(input).endsWith(`/api/v1${targetPath}`) && result.ok) {
        ambiguousCreate = true;
        await result.body?.cancel();
        throw new Error("synthetic response loss after Gitea committed the repository");
      }
      return result;
    },
  });
  await json(api(`${sourcePath}/contents/migrations/0001_demo.sql`, "POST", {
    content: Buffer.from("create table fixture(id int);\n").toString("base64"), message: "Initial fixture",
  }));
  const pinned = await forge.pinSource(source);
  const inspected = await forge.inspectSource(source, pinned.commitSha);
  const localRepo = await mkdtemp(join(tmpdir(), "app-copy-reader-fixture-"));
  t.after(() => rm(localRepo, { recursive: true, force: true }));
  const gitOpts = { cwd: localRepo, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: token ${sourceReadToken}`, GIT_TERMINAL_PROMPT: "0",
  } };
  const gitUrl = `${localUrl.origin}${sourcePath.replace("/repos", "")}.git`;
  await exec("git", ["init", "--bare", "--template="], gitOpts);
  await exec("git", ["fetch", "--depth=1", gitUrl, pinned.commitSha], gitOpts);
  await assert.rejects(exec("git", ["push", gitUrl, "FETCH_HEAD:refs/heads/reader-write-denied"], gitOpts));
  assert.equal((await api(`${sourcePath}/branches/reader-write-denied`, "GET")).status, 404);
  assert.deepEqual(inspected.migrations, [{ name: "0001_demo.sql", sql: "create table fixture(id int);\n" }]);
  await json(api(`${sourcePath}/contents/later.txt`, "POST", {
    content: Buffer.from("advanced HEAD").toString("base64"), message: "Advance source",
  }));
  const target = { appId: randomUUID(), jobId: randomUUID(), orgId, owner: forge.targetOwner(orgId) };
  const copied = await forge.transfer(source, pinned.commitSha, target, inspected.treeId);
  assert.ok(ambiguousCreate);
  assert.ok(ambiguousPush);
  assert.deepEqual(await forge.transfer(source, pinned.commitSha, target, inspected.treeId), copied);
  const targetRepo = `/repos/${target.owner}/${appRepoName(target.appId)}`;
  const commits = await json<{ sha: string; parents: unknown[] }[]>(api(`${targetRepo}/commits`, "GET"));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].sha, copied.targetCommitSha);
  assert.equal(commits[0].parents.length, 0);
  assert.equal((await api(`${targetRepo}/contents/later.txt`, "GET")).status, 404);
  await assert.rejects(() => forge.cleanup({ ...target, jobId: randomUUID() }), { code: "app_copy_target_conflict" });
  await forge.cleanup(target);
  await forge.cleanup(target);
  assert.equal((await api(targetRepo, "GET")).status, 404);
  assert.equal((await api(`${sourcePath}/contents/later.txt`, "GET")).status, 200);
  assert.deepEqual(unexpectedCredentialUses, []);
});
