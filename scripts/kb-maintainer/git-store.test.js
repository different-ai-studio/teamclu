"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ensureWikiRepo, commitAll, headCommit } = require("./git-store");

test("commitAll is a no-op when the working tree is already clean", () => {
  const wikiRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kb-git-"));
  ensureWikiRepo(wikiRoot);
  const before = headCommit(wikiRoot);
  const after = commitAll(wikiRoot, "ingest(add): documents/handbook/leave.md@abcdef123456");
  assert.equal(after, before);
});

test("wiki pages keep their bytes when git is set to check out CRLF", () => {
  const { execFileSync } = require("node:child_process");
  const store = require("./git-store");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-git-crlf-"));
  const wikiRoot = path.join(root, "wiki");
  const globalConfig = path.join(root, "gitconfig");
  fs.writeFileSync(globalConfig, "[core]\n\tautocrlf = true\n");
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  try {
    store.ensureWikiRepo(wikiRoot);
    const page = path.join(wikiRoot, "pages", "a.md");
    fs.writeFileSync(page, "one\ntwo\n");
    const commit = store.commitAll(wikiRoot, "add a");
    fs.writeFileSync(page, "changed\n");
    store.resetHard(wikiRoot, commit);
    assert.equal(fs.readFileSync(page, "utf8"), "one\ntwo\n");

    // A tree an older version checked out as CRLF goes back to the stored bytes.
    execFileSync("git", ["config", "--local", "--unset", "core.autocrlf"], { cwd: wikiRoot });
    fs.rmSync(page);
    execFileSync("git", ["-c", "core.autocrlf=true", "-c", "core.eol=crlf", "checkout", "--", "pages/a.md"], {
      cwd: wikiRoot,
      stdio: "ignore",
    });
    assert.equal(fs.readFileSync(page, "utf8"), "one\r\ntwo\r\n");
    store.ensureWikiRepo(wikiRoot);
    assert.equal(fs.readFileSync(page, "utf8"), "one\ntwo\n");
    assert.deepEqual(store.changedRelPaths(wikiRoot, commit), []);
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  }
});

test("ingestMessage accepts a source queued for recompile, which has no hash", () => {
  const { ingestMessage } = require("./git-store");
  assert.equal(ingestMessage("delete", "documents/a.md", null), "ingest(delete): documents/a.md@unknown");
});
