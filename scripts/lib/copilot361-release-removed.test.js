"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");

function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

test("nightly OSS release no longer dispatches Copilot361", () => {
  const workflow = read(".github/workflows/nightly-release-oss.yml");
  assert.doesNotMatch(workflow, /for brand in teamclu copilot361/);
  assert.doesNotMatch(workflow, /brand="\$brand"/);
  assert.match(workflow, /brand=teamclu/);
});

test("release-oss dispatch options publish TeamClu only", () => {
  const workflow = read(".github/workflows/release-oss.yml");
  assert.match(workflow, /options:\n\s+- teamclu\n/);
  assert.doesNotMatch(workflow, /^\s+- copilot361\s*$/m);
});

test("extension release defaults to TeamClu and refuses Copilot361", () => {
  const workflow = read(".github/workflows/release-extension.yml");
  assert.match(workflow, /default: teamclu/);
  assert.match(workflow, /inputs\.brand \|\| 'teamclu'/);
  assert.match(workflow, /BRAND" = "copilot361"/);
  assert.doesNotMatch(workflow, /default: copilot361/);
  assert.doesNotMatch(workflow, /inputs\.brand \|\| 'copilot361'/);
});
