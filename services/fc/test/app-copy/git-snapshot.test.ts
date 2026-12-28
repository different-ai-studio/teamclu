import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPinnedGit, transferPinnedGit } from "../../src/lib/app-copy/git-snapshot.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "app-copy-git-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "source");
  const target = join(root, "target");
  await mkdir(source);
  await mkdir(target);
  git(source, "init", "-b", "main");
  git(target, "init", "--bare", "-b", "main");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.invalid");
  const commit = () => {
    git(source, "add", ".");
    git(source, "commit", "-m", "fixture");
    return git(source, "rev-parse", "HEAD");
  };
  return { source, target, commit, from: { url: source }, to: { url: target } };
}

test("copies the exact pinned file tree as a root commit after source HEAD advances", async t => {
  const f = await fixture(t);
  await mkdir(join(f.source, "migrations"));
  await mkdir(join(f.source, "fixtures"));
  await writeFile(join(f.source, "fixtures", "synthetic.csv"), "id,name\n1,Example\n");
  await writeFile(join(f.source, "migrations", "0001_demo.sql"), "create table items(id int);\n");
  await writeFile(join(f.source, "run"), "echo hi\n");
  await chmod(join(f.source, "run"), 0o755);
  await symlink("run", join(f.source, "example"));
  const sha = f.commit();
  await writeFile(join(f.source, "run"), "echo changed\n");
  const later = f.commit();

  const inspection = await inspectPinnedGit(f.from, sha);
  assert.deepEqual(inspection.migrations, [{ name: "0001_demo.sql", sql: "create table items(id int);\n" }]);
  const result = await transferPinnedGit(f.from, sha, f.to, "main", inspection.treeId);
  assert.equal(result.treeId, git(f.source, "rev-parse", sha + "^{tree}"));
  assert.equal(git(f.target, "rev-list", "--parents", "--all"), result.targetCommitSha);
  assert.equal(git(f.target, "ls-tree", "-r", "main"), git(f.source, "ls-tree", "-r", sha));
  assert.equal(git(f.source, "rev-parse", "HEAD"), later);
  await assert.rejects(transferPinnedGit(f.from, sha, f.to, "main", "0".repeat(40)), /snapshot changed/i);
  assert.deepEqual(await transferPinnedGit(f.from, sha, f.to, "main", inspection.treeId), result);
});

test("rejects known credentials, database exports, and LFS pointers without echoing blob content", async t => {
  const f = await fixture(t);
  for (const [name, content, code] of [
    ["config.txt", "-----BEGIN PRIVATE KEY-----\nfixture-secret-marker", "app_copy_sensitive_content"],
    ["db.sql", "COPY sales FROM stdin;\nfixture-secret-marker\n\\.\n", "app_copy_sensitive_content"],
    ["image", "version https://git-lfs.github.com/spec/v1\noid sha256:" + "1".repeat(64), "app_copy_unsupported_git_object"],
  ]) {
    await writeFile(join(f.source, name), content);
    const sha = f.commit();
    await assert.rejects(inspectPinnedGit(f.from, sha), (error: unknown) =>
      (error as { code?: string }).code === code && !String(error).includes("fixture-secret-marker"));
    await rm(join(f.source, name));
  }
});

test("rejects gitlinks and does not overwrite unrelated target refs", async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, "seed"), "fixture");
  const sha = f.commit();
  const inspection = await inspectPinnedGit(f.from, sha);
  git(f.source, "push", f.target, sha + ":refs/heads/foreign");
  await assert.rejects(transferPinnedGit(f.from, sha, f.to, "main", inspection.treeId), { code: "app_copy_target_conflict" });
  git(f.source, "update-index", "--add", "--cacheinfo", "160000," + sha + ",nested");
  git(f.source, "commit", "-m", "gitlink");
  await assert.rejects(inspectPinnedGit(f.from, git(f.source, "rev-parse", "HEAD")), { code: "app_copy_unsupported_git_object" });
});

test("copies a published snapshot again without sending its shallow boundary", async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, "seed"), "original");
  f.commit();
  await writeFile(join(f.source, "seed"), "published");
  const sha = f.commit();
  const { treeId } = await inspectPinnedGit(f.from, sha);
  const first = await transferPinnedGit(f.from, sha, f.to, "main", treeId);
  const next = join(f.target, "..", "next");
  git(f.source, "init", "--bare", "-b", "main", next);
  const repeat = () => transferPinnedGit(f.to, first.targetCommitSha, { url: next }, "main", treeId);

  assert.deepEqual(await repeat(), first);
  assert.equal(git(next, "rev-parse", "--is-shallow-repository"), "false");
  assert.equal(git(next, "rev-list", "--parents", "--all"), first.targetCommitSha);
  assert.equal(git(next, "rev-parse", "main^{tree}"), treeId);
  git(next, "fsck", "--full");
  assert.deepEqual(await repeat(), first);
  assert.equal(git(f.target, "rev-parse", "main"), first.targetCommitSha);
});
