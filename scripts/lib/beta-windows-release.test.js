"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");
const fs = require("node:fs");

const repoRoot = path.resolve(__dirname, "../..");
const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/release-oss.yml"), "utf8");

test("TeamClu public publication depends on candidate acceptance, while GitHub publishing stays independent", () => {
  const promote = workflow.split("\n  publish-manifest:\n")[1].split("\n  # TeamClu only.")[0];
  const github = workflow.split("\n  publish-github-release:\n")[1];
  assert.match(promote, /needs: \[[^\n]*accept-windows-candidate/);
  assert.match(promote, /needs\.accept-windows-candidate\.result == 'success'/);
  assert.match(promote, /actions\/download-artifact[^]*name: teamclu-windows-upgrade-proof/);
  assert.match(promote, /oss-release-cdn\.sh refresh[^]*beta_windows_release\.py confirm-public/);
  assert.match(promote, /failure\(\)[^]*beta_windows_release\.py restore-public/);
  assert.doesNotMatch(github, /windows-candidate|beta_windows_release\.py/);
});

test("Windows Beta asset identity, signatures, and publication guards", () => {
  execFileSync("python3", ["scripts/lib/test_beta_windows_release.py"], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: "inherit",
  });
});
