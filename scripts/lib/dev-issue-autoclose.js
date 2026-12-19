"use strict";

const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

function findClosingIssues(pr, repo) {
  const text = [pr.title, pr.body].join("\n")
    .replace(/<!--[^]*?-->/g, "")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[^]*?(?:^ {0,3}\1[ \t]*$|(?![^]))/gm, "")
    .replace(/(`+)[^\n]*?\1/g, "");
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyword = "close[sd]?|fix(?:e[sd])?|resolve[sd]?";
  const prefix = "#|" + escapedRepo + "#|https://github\\.com/" + escapedRepo + "/issues/";
  const reference = new RegExp(
    "(?:^|[^A-Za-z0-9_])(?:" + keyword + "):?\\s+(?:" + prefix + ")([1-9][0-9]*)\\b",
    "gi",
  );
  return [...new Set(Array.from(text.matchAll(reference), (match) => match[1]))];
}

async function closeIssuesForCommits(repo, commits, github) {
  for (const sha of commits) {
    const pulls = await github.listPulls(sha);
    const pr = pulls.find((candidate) =>
      candidate.merged_at && candidate.merge_commit_sha === sha
      && candidate.base?.ref === "dev" && candidate.base.repo?.full_name === repo,
    );
    if (!pr) continue;

    const text = await github.getClosingText(pr.number);
    // A replay must not act on references added to the PR after it merged.
    if ([text.lastEditedAt, text.lastRenamedAt].some((time) => time && time > pr.merged_at)) {
      console.log("PR #" + pr.number + ": title or body changed after merge; skipped");
      continue;
    }

    for (const number of findClosingIssues(text, repo)) {
      if (number === String(pr.number)) continue;
      const issue = await github.getIssue(number);
      if (issue?.state !== "open" || issue.pull_request) continue;
      await github.closeIssue(number, "Closed by #" + pr.number + ", merged into `dev` as " + sha + ".");
      console.log("#" + number + ": closed for PR #" + pr.number);
    }
  }
}

function githubClient(repo) {
  async function get(endpoint, allowMissing = false) {
    const response = await fetch(process.env.GITHUB_API_URL + "/repos/" + repo + "/" + endpoint, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + process.env.GH_TOKEN,
      },
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error("GitHub API " + response.status + " for " + endpoint);
    return response.json();
  }

  return {
    getClosingText(number) {
      const [owner, name] = repo.split("/");
      const query = `
        query($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              title
              body
              lastEditedAt
              timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 1) {
                nodes { ... on RenamedTitleEvent { createdAt } }
              }
            }
          }
        }
      `;
      const result = JSON.parse(execFileSync("gh", [
        "api", "graphql", "-f", "query=" + query,
        "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + number,
      ], { encoding: "utf8" }));
      const pr = result.data.repository.pullRequest;
      return {
        title: pr.title,
        body: pr.body,
        lastEditedAt: pr.lastEditedAt,
        lastRenamedAt: pr.timelineItems.nodes[0]?.createdAt,
      };
    },
    async listPulls(sha) {
      const pulls = [];
      const pageSize = 100;
      for (let page = 1; ; page++) {
        const batch = await get("commits/" + sha + "/pulls?per_page=" + pageSize + "&page=" + page);
        pulls.push(...batch);
        if (batch.length < pageSize) return pulls;
      }
    },
    getIssue: (number) => get("issues/" + number, true),
    closeIssue: (number, comment) => {
      execFileSync("gh", [
        "issue", "close", number, "-R", repo, "--reason", "completed", "--comment", comment,
      ], { stdio: "inherit" });
    },
  };
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const repo = event.repository.full_name;
  const commits = execFileSync("git", [
    "rev-list", "--first-parent", "--reverse", event.before + ".." + event.after,
  ], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean);
  await closeIssuesForCommits(repo, commits, githubClient(repo));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { findClosingIssues, closeIssuesForCommits };
