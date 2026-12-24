"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { findClosingIssues, closeIssuesForCommits } = require("./dev-issue-autoclose");

const repo = "different-ai-studio/teamclu";
const mergeSha = "ec55f721a8aae92cf5b654500c70b5c5e17f1a15";

function pullRequest(overrides = {}) {
  return {
    number: 2620,
    title: "Reuse app sessions",
    body: "## Related Issue\n\nFixes #2147\n",
    merged_at: "2026-12-19T03:46:57Z",
    merge_commit_sha: mergeSha,
    base: { ref: "dev", repo: { full_name: repo } },
    ...overrides,
  };
}

test("runs the issue closer only for a trusted dev push", () => {
  const workflow = fs.readFileSync(
    path.resolve(__dirname, "../../.github/workflows/close-issues-on-dev-merge.yml"),
    "utf8",
  );
  assert.match(workflow, /\non:\n  push:\n    branches: \[dev\]/);
  assert.doesNotMatch(workflow, /\n  pull_request(?:_target)?:/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /node scripts\/lib\/dev-issue-autoclose\.js/);
});

test("recognizes and deduplicates closing references from the PR title and body", () => {
  const pr = pullRequest({
    title: "Fixes #2147",
    body: [
      "Fixes #2147",
      "cLoSeS: different-ai-studio/teamclu#23",
      "Resolved https://github.com/different-ai-studio/teamclu/issues/42",
      "Refs #4",
      "Fixes another/repo#5",
      "Fixes https://github.com/another/repo/issues/6",
      "<!-- Fixes #7 -->",
      'Example `Fixes #8`.',
      "\x60\x60\x60md\nFixes #9\n\x60\x60\x60",
      "suffixfixes #10",
    ].join("\n"),
  });
  assert.deepEqual(findClosingIssues(pr, repo), ["2147", "23", "42"]);
});

test("selects only the PR merged by the dev commit, and closes only open issues", async () => {
  const actual = pullRequest({ body: "Fixes #2147\nCloses #100\nFixes #101\nFixes #102\nFixes #2620" });
  const conflicts = [
    pullRequest({ number: 82, body: "Fixes #82", merged_at: null }),
    pullRequest({ number: 83, body: "Fixes #83", merge_commit_sha: "another-sha" }),
    pullRequest({ number: 84, body: "Fixes #84", base: { ...actual.base, ref: "main" } }),
    pullRequest({ number: 85, body: "Fixes #85", base: { ...actual.base, repo: { full_name: "fork/teamclu" } } }),
  ];
  const lookedUp = [];
  const closed = [];
  const nextSha = "343542be68c92f8e98d85cdf42a7ae4cc22d165b";
  await closeIssuesForCommits(repo, [mergeSha, nextSha], {
    listPulls: async (sha) => sha === mergeSha ? [...conflicts, actual] : [],
    getClosingText: async () => actual,
    getIssue: async (number) => {
      lookedUp.push(number);
      return {
        2147: { state: "open" },
        100: { state: "closed" },
        101: { state: "open", pull_request: {} },
      }[number] ?? null;
    },
    closeIssue: async (number, comment) => closed.push([number, comment]),
  });
  assert.deepEqual(lookedUp, ["2147", "100", "101", "102"]);
  assert.deepEqual(closed, [["2147", "Closed by #2620, merged into `dev` as " + mergeSha + "."]]);
});

test("fails the workflow when a repository API call fails", async () => {
  await assert.rejects(closeIssuesForCommits(repo, [mergeSha], {
    listPulls: async () => [pullRequest()],
    getClosingText: async () => pullRequest(),
    getIssue: async () => { throw new Error("GitHub API 403"); },
    closeIssue: async () => assert.fail("must not close"),
  }), /GitHub API 403/);
});

test("skips PR text edited after the merge even when the new text contains a closing reference", async () => {
  const pr = pullRequest();
  await closeIssuesForCommits(repo, [mergeSha], {
    listPulls: async () => [pr],
    getClosingText: async () => ({
      ...pr,
      lastEditedAt: "2026-12-19T03:47:00Z",
    }),
    getIssue: async () => assert.fail("must not look up an issue from edited text"),
    closeIssue: async () => assert.fail("must not close"),
  });
});
