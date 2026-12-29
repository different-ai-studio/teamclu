"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");
const releaseOss = fs.readFileSync(path.join(repoRoot, ".github/workflows/release-oss.yml"), "utf8");
const rolloutOss = fs.readFileSync(path.join(repoRoot, ".github/workflows/rollout-oss.yml"), "utf8");
const nightlyOss = fs.readFileSync(path.join(repoRoot, ".github/workflows/nightly-release-oss.yml"), "utf8");

test("release-oss supports rollout publish_mode without touching latest.json or GitHub Release", () => {
  assert.match(releaseOss, /publish_mode:/);
  assert.match(releaseOss, /oss_rollout\.py start-from-release/);
  assert.match(releaseOss, /oss_rollout\.py confirm-rollout/);
  assert.match(releaseOss, /oss_rollout\.py restore-rollout/);

  const githubJob = releaseOss.split(/\r?\n  publish-github-release:\r?\n/)[1];
  assert.ok(githubJob, "publish-github-release job should exist");
  assert.match(githubJob, /inputs\.publish_mode != 'rollout'/);
});

test("rollout-oss provides status/start/scale/pause/resume/abort/promote with CDN refresh and read-back", () => {
  for (const action of ["status", "start", "scale", "pause", "resume", "abort", "promote"]) {
    assert.match(rolloutOss, new RegExp(`- ${action}\\b`));
  }
  assert.match(rolloutOss, /group: rollout-oss-teamclu/);
  assert.match(rolloutOss, /oss_rollout\.py confirm-rollout/);
  assert.match(rolloutOss, /oss_rollout\.py confirm-promote/);
  assert.match(rolloutOss, /oss_rollout\.py restore-rollout/);
});

test("nightly-release-oss forwards publish_mode to teamclu while keeping copilot361 direct", () => {
  assert.match(nightlyOss, /publish_mode:/);
  assert.match(nightlyOss, /brand="teamclu"[\s\S]*publish_mode="\$TEAMCLU_PUBLISH_MODE"/);
  assert.match(nightlyOss, /brand="copilot361"[\s\S]*publish_mode="direct"/);
});

test("TeamClu domestic Beta rollout policy and lifecycle unit tests", () => {
  const python = process.platform === "win32" ? "python" : "python3";
  execFileSync(python, ["scripts/lib/test_oss_rollout.py"], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: "inherit",
  });
});
