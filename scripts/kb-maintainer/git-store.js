"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Wiki pages are LF bytes that get hashed and synced. Git for Windows defaults
// to core.autocrlf=true, which would check them out as CRLF.
const GIT_BYTE_ARGS = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.quotepath=false"];

function git(wikiRoot, args) {
  try {
    return execFileSync(
      "git",
      ["-c", "user.name=kb-maintainer", "-c", "user.email=kb-maintainer@local", "-c", "commit.gpgsign=false", ...GIT_BYTE_ARGS, ...args],
      { cwd: wikiRoot, encoding: "utf8" },
    ).trim();
  } catch (error) {
    const detail = [error.stderr, error.stdout]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join("\n");
    const message = detail || error.message;
    throw new Error(message);
  }
}

function gitShow(wikiRoot, commit, rel) {
  return execFileSync(
    "git",
    [...GIT_BYTE_ARGS, "show", `${commit}:${rel}`],
    { cwd: wikiRoot },
  );
}

// The setting lives in the repository too, for git runs outside this module.
function pinLineEndings(wikiRoot) {
  let pinned = "";
  try {
    pinned = git(wikiRoot, ["config", "--local", "--get", "core.autocrlf"]);
  } catch {
    // Not set yet.
  }
  if (pinned === "false") return;
  // "input" ignores a CRLF checkout, so only real edits count as changes here.
  const edited = git(wikiRoot, ["-c", "core.autocrlf=input", "status", "--porcelain"]);
  git(wikiRoot, ["config", "--local", "core.autocrlf", "false"]);
  git(wikiRoot, ["config", "--local", "core.eol", "lf"]);
  if (edited) return;
  // An older version may have checked this tree out as CRLF. Reading HEAD into
  // the index forgets the file stats, so the reset writes the stored bytes.
  git(wikiRoot, ["read-tree", "HEAD"]);
  git(wikiRoot, ["reset", "--hard", "HEAD"]);
}

function ensureWikiRepo(wikiRoot) {
  fs.mkdirSync(path.join(wikiRoot, "pages"), { recursive: true });
  const indexPath = path.join(wikiRoot, "index.md");
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, "# LLM Wiki\n");
  }
  if (!fs.existsSync(path.join(wikiRoot, ".git"))) {
    git(wikiRoot, ["init"]);
    git(wikiRoot, ["add", "-A"]);
    git(wikiRoot, ["commit", "--allow-empty", "-m", "init wiki"]);
  }
  pinLineEndings(wikiRoot);
}

function headCommit(wikiRoot) {
  return git(wikiRoot, ["rev-parse", "HEAD"]);
}

function changedRelPaths(wikiRoot, fromCommit) {
  const diff = git(wikiRoot, ["diff", "--name-only", fromCommit]);
  const untracked = git(wikiRoot, ["ls-files", "--others", "--exclude-standard"]);
  const names = new Set(
    [...diff.split("\n"), ...untracked.split("\n")].map((line) => line.trim()).filter(Boolean),
  );
  return [...names].sort();
}

function commitAll(wikiRoot, message) {
  git(wikiRoot, ["add", "-A"]);
  const status = git(wikiRoot, ["status", "--porcelain"]);
  if (!status) {
    return headCommit(wikiRoot);
  }
  git(wikiRoot, ["commit", "-m", message]);
  return headCommit(wikiRoot);
}

function resetHard(wikiRoot, commit) {
  git(wikiRoot, ["reset", "--hard", commit]);
  git(wikiRoot, ["clean", "-fd"]);
}

function ingestMessage(action, sourcePath, sourceSha256) {
  // A source queued for recompile has no hash until it compiles again.
  return `ingest(${action}): ${sourcePath}@${String(sourceSha256 || "unknown").slice(0, 12)}`;
}

module.exports = {
  GIT_BYTE_ARGS,
  git,
  gitShow,
  ensureWikiRepo,
  headCommit,
  changedRelPaths,
  commitAll,
  resetHard,
  ingestMessage,
};
