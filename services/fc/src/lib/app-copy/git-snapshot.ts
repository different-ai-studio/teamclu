import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ApiError } from "../http-utils.js";
import { parseAppMigrations } from "../provisioning/app-migrations.js";

export interface CopyGitRemote {
  url: string;
  authorization?: string;
}

export const COPY_GIT_OBJECT_ID = /^[0-9a-f]{40}$/;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_TREE_ENTRIES = 12_000;
const COMMIT_MESSAGE = "Initial TeamClu app snapshot";

export function assertShareableCopyText(text: string): void {
  if (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) ||
    /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|sk_live_[A-Za-z0-9]{16,})\b/.test(text) ||
    /\b(?:postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?|https?):\/\/[^\s/@:]+:[^\s/@]+@/i.test(text) ||
    /^-- PostgreSQL database dump\b/m.test(text) ||
    /^COPY .* FROM stdin;\r?$/mi.test(text)
  ) {
    throw new ApiError(422, "app_copy_sensitive_content", "The source contains recognized credentials or exported data.");
  }
}

function unsupportedObject(): never {
  throw new ApiError(422, "app_copy_unsupported_git_object", "The source contains a Git LFS pointer, submodule, or unsupported Git object.");
}

function oversizedSnapshot(): never {
  throw new ApiError(422, "app_copy_snapshot_too_large", "The Git snapshot exceeds the supported copy size.");
}

function git(cwd: string, args: string[], remote?: CopyGitRemote, signal?: AbortSignal, input?: string): Promise<Buffer> {
  const local = remote && isAbsolute(remote.url);
  const config = [
    ["core.hooksPath", "/dev/null"], ["credential.helper", ""],
    ["http.followRedirects", "false"], ["protocol.allow", "never"],
    ["protocol.https.allow", "always"], ["protocol.http.allow", "always"],
    ["protocol.file.allow", local ? "always" : "never"],
    ...(remote?.authorization ? [["http.extraHeader", `Authorization: ${remote.authorization}`]] : []),
  ];
  const env = {
    PATH: process.env.PATH,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
    GIT_AUTHOR_NAME: "TeamClu",
    GIT_AUTHOR_EMAIL: "apps@teamclu.invalid",
    GIT_AUTHOR_DATE: "@946684800 +0000",
    GIT_COMMITTER_NAME: "TeamClu",
    GIT_COMMITTER_EMAIL: "apps@teamclu.invalid",
    GIT_COMMITTER_DATE: "@946684800 +0000",
  };
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, {
      cwd, env, signal, encoding: "buffer", timeout: 15_000,
      killSignal: "SIGKILL", maxBuffer: MAX_TREE_BYTES + 2 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        // Git stderr and child errors can include URLs or transport headers.
        reject(new ApiError(502, "app_copy_git_unavailable", "Git could not read or write the copy snapshot."));
      } else {
        resolve(stdout);
      }
    });
    child.stdin?.on("error", () => { /* exit is reported by execFile */ });
    child.stdin?.end(input);
  });
}

async function withPinnedGit<T>(
  remote: CopyGitRemote, sha: string, signal: AbortSignal | undefined, fn: (directory: string) => Promise<T>,
): Promise<T> {
  if (!COPY_GIT_OBJECT_ID.test(sha)) unsupportedObject();
  const directory = await mkdtemp(join(tmpdir(), "app-copy-git-"));
  try {
    await git(directory, ["init", "--bare", "--template="], undefined, signal);
    await git(directory, ["fetch", "--no-tags", "--depth=1", "--no-recurse-submodules", "--", remote.url, sha], remote, signal);
    const fetched = String(await git(directory, ["rev-parse", "FETCH_HEAD^{commit}"], undefined, signal)).trim();
    if (fetched !== sha) unsupportedObject();
    return await fn(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

export function inspectPinnedGit(remote: CopyGitRemote, sha: string, signal?: AbortSignal) {
  return withPinnedGit(remote, sha, signal, async cwd => {
    const treeId = String(await git(cwd, ["rev-parse", `${sha}^{tree}`], undefined, signal)).trim();
    const records = String(await git(cwd, ["ls-tree", "-rlz", treeId], undefined, signal)).split("\0").filter(Boolean);
    let bytes = 0;
    if (records.length > MAX_TREE_ENTRIES) oversizedSnapshot();
    const entries = records.map(record => {
      const separator = record.indexOf("\t");
      const [mode, type, oid, size] = record.slice(0, separator).trim().split(/\s+/);
      if (type !== "blob" || !["100644", "100755", "120000"].includes(mode) || !COPY_GIT_OBJECT_ID.test(oid)) {
        unsupportedObject();
      }
      bytes += Number(size);
      if (!Number.isSafeInteger(bytes) || bytes > MAX_TREE_BYTES) oversizedSnapshot();
      const file = record.slice(separator + 1);
      const basename = file.split("/").at(-1) ?? "";
      if (
        (/^\.env(?:$|\.)/i.test(basename) && !/\.(?:example|sample|template)$/i.test(basename)) ||
        /(?:^|\/)(?:id_(?:rsa|ed25519)|.*\.(?:p12|pfx|dump|sqlite3?|db))(?:$|\/)/i.test(file)
      ) {
        throw new ApiError(422, "app_copy_sensitive_content", "The source contains recognized credentials or exported data.");
      }
      return { oid, file, mode };
    });
    const output = await git(cwd, ["cat-file", "--batch"], undefined, signal, entries.map(entry => entry.oid + "\n").join(""));
    const migrations: { name: string; sql: string }[] = [];
    let offset = 0;
    for (const entry of entries) {
      const headerEnd = output.indexOf(10, offset);
      if (headerEnd < offset) unsupportedObject();
      const [oid, type, size] = output.toString("utf8", offset, headerEnd).split(" ");
      const end = headerEnd + 1 + Number(size);
      if (oid !== entry.oid || type !== "blob" || !Number.isSafeInteger(end) || output[end] !== 10) unsupportedObject();
      const content = output.subarray(headerEnd + 1, end).toString("utf8");
      offset = end + 1;
      if (content.startsWith("version https://git-lfs.github.com/spec/v1\n") ||
          content.startsWith("version https://git-lfs.github.com/spec/v1\r\n")) unsupportedObject();
      assertShareableCopyText(content);
      if (/^migrations\/[^/]+\.sql$/.test(entry.file)) {
        if (entry.mode === "120000") unsupportedObject();
        migrations.push({ name: entry.file.slice("migrations/".length), sql: content });
      }
    }
    return { treeId, migrations: parseAppMigrations(migrations) };
  });
}

export function transferPinnedGit(
  source: CopyGitRemote, sha: string, destination: CopyGitRemote, branch: string, expectedTree: string, signal?: AbortSignal,
) {
  return withPinnedGit(source, sha, signal, async cwd => {
    const treeId = String(await git(cwd, ["rev-parse", `${sha}^{tree}`], undefined, signal)).trim();
    if (treeId !== expectedTree) {
      throw new ApiError(409, "app_copy_git_snapshot_changed", "The verified Git snapshot changed.");
    }
    await git(cwd, ["check-ref-format", `refs/heads/${branch}`], undefined, signal);
    const ref = `refs/heads/${branch}`;
    const targetCommitSha = String(await git(cwd, ["commit-tree", treeId, "-m", COMMIT_MESSAGE], undefined, signal)).trim();
    // Copying an unchanged snapshot recreates the very same parentless commit.
    // The depth-one fetch marked it shallow even though its history is complete.
    // Drop that marker only in this temporary bare repo so push sends a full root.
    if (targetCommitSha === sha) await rm(join(cwd, "shallow"), { force: true });
    const verifyRefs = async () => {
      const refs = String(await git(cwd, ["ls-remote", "--refs", "--", destination.url], destination, signal)).trim();
      if (!refs) return false;
      if (refs === `${targetCommitSha}\t${ref}`) return true;
      throw new ApiError(409, "app_copy_target_conflict", "The target Git repository already contains unrelated refs.");
    };
    if (!await verifyRefs()) {
      try {
        await git(cwd, [
          "push", "--no-verify", `--force-with-lease=${ref}:`, "--", destination.url, `${targetCommitSha}:${ref}`,
        ], destination, signal);
      } catch (error) {
        if (!await verifyRefs()) throw error;
      }
    }
    if (!await verifyRefs()) {
      throw new ApiError(502, "app_copy_git_unavailable", "The target Git snapshot could not be verified.");
    }
    return { treeId, targetCommitSha };
  });
}
