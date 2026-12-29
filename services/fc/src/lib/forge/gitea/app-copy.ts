import type { CopyGit, GitCopySource, GitCopyTarget } from "../../app-copy/contract.js";
export type { GitCopySource, GitCopyTarget } from "../../app-copy/contract.js";
import { COPY_GIT_OBJECT_ID, inspectPinnedGit, transferPinnedGit } from "../../app-copy/git-snapshot.js";
import { ApiError } from "../../http-utils.js";
import { appRepoName, GITEA_AUTH_KIND, giteaOrgName, makeGiteaClient, repoOwnerFromRemote, type GiteaConfig } from "./client.js";
import { giteaAccountAuthEnabled } from "./sync-runner.js";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TARGET_BRANCH = "main";

type Repo = {
  id?: number;
  name?: string;
  description?: string;
  private?: boolean;
  ssh_url?: string;
  default_branch?: string;
  empty?: boolean;
  permissions?: { pull?: boolean; push?: boolean; admin?: boolean };
};

function unavailable(): never {
  throw new ApiError(502, "app_copy_git_unavailable", "The copy could not access its managed Git repository.");
}

function sourceUnavailable(): never {
  throw new ApiError(422, "app_copy_source_unavailable", "The source needs a supported private repository and a default branch commit.");
}

function sourceReaderUnavailable(): never {
  throw new ApiError(503, "app_copy_source_reader_unavailable", "The copy needs a dedicated pull-only Git source account.");
}

function targetConflict(): never {
  throw new ApiError(409, "app_copy_target_conflict", "The target Git repository cannot be attributed to this copy task.");
}

function normalizedBase(raw: string): string {
  const base = new URL(raw);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) unavailable();
  return base.href.replace(/\/+$/, "");
}

export function makeGitCopyForge(config: GiteaConfig, options: {
  sourceReadToken: string;
  verifyReader?: (signal: AbortSignal) => Promise<void>;
  accountAuth?: boolean;
  fetch?: typeof fetch;
}) {
  const base = normalizedBase(config.url);
  const sourceToken = options?.sourceReadToken?.trim();
  if (!sourceToken || sourceToken === config.token.trim() || /[\r\n]/.test(sourceToken)) sourceReaderUnavailable();
  const authorization = { source: `token ${sourceToken}`, target: `token ${config.token}` };
  if (!config.token || /[\r\n]/.test(config.token) || !/^[a-zA-Z0-9_-]+$/.test(config.owner)) unavailable();
  const fetchFn = options.fetch ?? fetch;
  const accountAuth = options.accountAuth ?? giteaAccountAuthEnabled();

  function request(signal?: AbortSignal): typeof fetch {
    return (input, init) => fetchFn(input, {
      ...init,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
  }

  const repoPath = (owner: string, appId: string) => `${owner}/${appRepoName(appId)}`;
  const apiRepo = (owner: string, appId: string) => `/api/v1/repos/${repoPath(owner, appId)}`;
  type Access = keyof typeof authorization;
  const gitRemote = (owner: string, appId: string, access: Access) => ({
    url: `${base}/${repoPath(owner, appId)}.git`, authorization: authorization[access],
  });

  async function api(path: string, signal?: AbortSignal, init?: RequestInit, access: Access = "target"): Promise<Response> {
    if (access === "source" && init?.method && init.method !== "GET") sourceReaderUnavailable();
    try {
      return await request(signal)(base + path, {
        ...init, headers: { Authorization: authorization[access], "Content-Type": "application/json" },
      });
    } catch {
      return unavailable();
    }
  }

  async function readRepo(owner: string, appId: string, signal?: AbortSignal, access: Access = "target"): Promise<Repo | null> {
    const response = await api(apiRepo(owner, appId), signal, undefined, access);
    if (access === "source" && (response.status === 401 || response.status === 403)) sourceReaderUnavailable();
    if (response.status === 404) return null;
    if (!response.ok) unavailable();
    try {
      return await response.json() as Repo;
    } catch {
      return unavailable();
    }
  }

  function sourceOwner(source: GitCopySource): string {
    if (!UUID.test(source.appId) || !UUID.test(source.orgId) || source.gitAuthKind !== GITEA_AUTH_KIND) sourceUnavailable();
    let owner: string | null;
    try {
      owner = repoOwnerFromRemote(source.gitRemoteUrl);
    } catch {
      return sourceUnavailable();
    }
    if (!owner || (owner !== config.owner && owner !== giteaOrgName(source.orgId)) ||
        !source.gitRemoteUrl?.endsWith(`/${appRepoName(source.appId)}.git`)) sourceUnavailable();
    return owner;
  }

  async function readSource(source: GitCopySource, signal?: AbortSignal) {
    const owner = sourceOwner(source);
    if (options.verifyReader) {
      const timeout = AbortSignal.timeout(10_000);
      await options.verifyReader(signal ? AbortSignal.any([signal, timeout]) : timeout).catch(sourceReaderUnavailable);
    }
    const repo = await readRepo(owner, source.appId, signal, "source");
    if (repo?.private !== true || repo.name !== appRepoName(source.appId)) sourceUnavailable();
    if (source.repositoryId && (!Number.isSafeInteger(repo.id) || String(repo.id) !== source.repositoryId)) {
      sourceUnavailable();
    }
    // Gitea's Git endpoints authorize the account's repository role, even for
    // a token with read-only REST scopes. Reject inherited write/admin too.
    if (repo.permissions?.pull !== true || repo.permissions.push !== false || repo.permissions.admin !== false) {
      sourceReaderUnavailable();
    }
    return { owner, repo };
  }

  function targetMarker(target: GitCopyTarget): string {
    if (![target.appId, target.orgId, target.jobId].every(value => UUID.test(value)) ||
      (target.owner !== config.owner && target.owner !== giteaOrgName(target.orgId))) targetConflict();
    return `TeamClu app copy job ${target.jobId}`;
  }

  async function readTarget(target: GitCopyTarget, signal?: AbortSignal) {
    const marker = targetMarker(target);
    const repo = await readRepo(target.owner, target.appId, signal);
    if (repo && (repo.private !== true || repo.name !== appRepoName(target.appId) || repo.description !== marker)) targetConflict();
    return repo;
  }

  async function ensureTarget(target: GitCopyTarget, signal?: AbortSignal): Promise<Repo> {
    const found = await readTarget(target, signal);
    if (found) return found;
    if (target.owner === giteaOrgName(target.orgId)) {
      try {
        await makeGiteaClient({ ...config, url: base, fetch: request(signal) }).ensureOrg(target.owner);
      } catch {
        return unavailable();
      }
    }
    await api(`/api/v1/orgs/${target.owner}/repos`, signal, {
      method: "POST",
      body: JSON.stringify({
        name: appRepoName(target.appId), private: true, auto_init: false,
        default_branch: TARGET_BRANCH, description: targetMarker(target),
      }),
    }).catch(() => undefined);
    // Reconcile success, conflicting creation, and a response lost after create.
    return await readTarget(target, signal) ?? unavailable();
  }

  return {
    sourceOwner,
    targetOwner(orgId: string): string {
      if (!UUID.test(orgId)) targetConflict();
      return accountAuth ? giteaOrgName(orgId) : config.owner;
    },

    async pinSource(source: GitCopySource, signal?: AbortSignal): Promise<{ defaultBranch: string; commitSha: string; repositoryId?: string }> {
      const { owner, repo } = await readSource(source, signal);
      const branch = source.branch ?? repo.default_branch?.trim();
      if (!branch) sourceUnavailable();
      const response = await api(`${apiRepo(owner, source.appId)}/branches/${encodeURIComponent(branch)}`, signal, undefined, "source");
      if (response.status === 404) sourceUnavailable();
      if (!response.ok) unavailable();
      const data = await response.json().catch(() => unavailable()) as { commit?: { id?: string } };
      const sha = data.commit?.id;
      if (!sha || !COPY_GIT_OBJECT_ID.test(sha)) sourceUnavailable();
      if (source.branch) {
        if (!repo.id || !Number.isSafeInteger(repo.id)) sourceUnavailable();
        return { defaultBranch: branch, commitSha: sha, repositoryId: String(repo.id) };
      }
      return { defaultBranch: branch, commitSha: sha };
    },

    async inspectSource(source: GitCopySource, sha: string, signal?: AbortSignal) {
      const { owner } = await readSource(source, signal);
      return inspectPinnedGit(gitRemote(owner, source.appId, "source"), sha, signal);
    },

    async transfer(source: GitCopySource, sha: string, target: GitCopyTarget, expectedTree: string, signal?: AbortSignal) {
      const { owner } = await readSource(source, signal);
      if (target.appId === source.appId) targetConflict();
      const repo = await ensureTarget(target, signal);
      const remoteUrl = repo.ssh_url;
      if (!remoteUrl || repoOwnerFromRemote(remoteUrl) !== target.owner ||
          !remoteUrl.endsWith(`/${appRepoName(target.appId)}.git`) || !/^(?:ssh:\/\/)?[a-zA-Z0-9._-]+@/.test(remoteUrl)) unavailable();
      if (repo.default_branch !== TARGET_BRANCH) targetConflict();
      const result = await transferPinnedGit(
        gitRemote(owner, source.appId, "source"), sha, gitRemote(target.owner, target.appId, "target"), TARGET_BRANCH, expectedTree, signal,
      );
      return { ...result, remoteUrl };
    },

    async verifyTarget(target: GitCopyTarget, expectedCommit: string, signal?: AbortSignal): Promise<void> {
      const repo = await readTarget(target, signal);
      if (!repo || repo.empty === true) unavailable();
      if (repo.default_branch !== TARGET_BRANCH || !COPY_GIT_OBJECT_ID.test(expectedCommit)) targetConflict();
      const response = await api(`${apiRepo(target.owner, target.appId)}/branches/${TARGET_BRANCH}`, signal);
      if (!response.ok) unavailable();
      const branch = await response.json().catch(() => unavailable()) as { commit?: { id?: string } };
      if (branch.commit?.id !== expectedCommit) targetConflict();
    },

    async cleanup(target: GitCopyTarget, signal?: AbortSignal): Promise<void> {
      if (!await readTarget(target, signal)) return;
      const response = await api(apiRepo(target.owner, target.appId), signal, { method: "DELETE" });
      if (!response.ok && response.status !== 404) unavailable();
    },
  } satisfies CopyGit;
}

export type GitCopyForge = ReturnType<typeof makeGitCopyForge>;
