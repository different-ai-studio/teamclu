import { ApiError } from "../http-utils.js";
import type { AppTarget, SourcePin } from "../repository-contract.js";
import type { TeamCluForge } from "../teamclu-apps/forge.js";
import { isBindingRevision } from "./access.js";
import { validEnvironmentBranch } from "./create.js";
import { environmentUnavailable } from "./resolve.js";

type SourceActor = {
  userId: string;
  service: { rpc(name: string, input: object): Promise<any> };
  forge: Pick<TeamCluForge, "environmentBranches">;
};

async function readSource(appId: string, appEnvironmentId: string | null, actor: SourceActor) {
  const {data, error} = await actor.service.rpc("read_app_environment_source", {
    p_caller_user_id: actor.userId, p_app_id: appId, p_app_environment_id: appEnvironmentId,
  });
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "App environment not found");
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Source access denied");
  if (error?.code === "PT409" || error?.code === "55P03") {
    throw new ApiError(409, "app_environment_conflict", "Source repository unavailable");
  }
  if (error || data?.appId !== appId || data.appEnvironmentId !== appEnvironmentId
      || !data.remote?.remoteUrl || (appEnvironmentId !== null && (!isBindingRevision(data.bindingRevision)
        || typeof data.branch !== "string" || !validEnvironmentBranch(data.branch)))) environmentUnavailable();
  return data;
}

// One short authorization transaction on each side of the provider calls.
// No request-supplied repository, branch or source proof is accepted.
async function withSource<T>(appId: string, appEnvironmentId: string | null, actor: SourceActor,
  read: (git: Awaited<ReturnType<TeamCluForge["environmentBranches"]>>, branch: string, revision: string) => Promise<T>,
): Promise<T> {
  const before = await readSource(appId, appEnvironmentId, actor);
  let result: T;
  try {
    if (!actor.forge.environmentBranches) environmentUnavailable();
    const git = await actor.forge.environmentBranches({
      id:appId, git_remote_url:before.remote.remoteUrl, git_auth_kind:before.remote.authKind,
    });
    result = await read(git, before.branch, before.bindingRevision);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    environmentUnavailable();
  }
  const after = await readSource(appId, appEnvironmentId, actor);
  if (before.remote.remoteUrl !== after.remote.remoteUrl || before.remote.authKind !== after.remote.authKind
      || before.branch !== after.branch || before.bindingRevision !== after.bindingRevision) {
    throw new ApiError(409, "app_environment_conflict", "Source binding changed");
  }
  return result;
}

export function listEnvironmentBranches(appId: string, actor: SourceActor, cursor?: string) {
  return withSource(appId, null, actor, async git => {
    if (!git.list) environmentUnavailable();
    return git.list(cursor);
  });
}

export function resolveBuildSource({appId, appEnvironmentId}: AppTarget, actor: SourceActor): Promise<SourcePin> {
  if (!appEnvironmentId) throw new ApiError(409, "app_environment_required", "Specify appEnvironmentId");
  return withSource(appId, appEnvironmentId, actor, async (git, branch, bindingRevision) => {
    if (!git.repositoryId || !git.tree) environmentUnavailable();
    const repositoryId = await git.repositoryId();
    const commitSha = await git.head(branch);
    if (!commitSha) throw new ApiError(409, "branch_missing", "Bound branch not found");
    const treeSha = await git.tree(commitSha);
    if (repositoryId !== await git.repositoryId()) {
      throw new ApiError(409, "app_environment_conflict", "Repository identity changed");
    }
    return {appId, appEnvironmentId, repositoryId, branch, bindingRevision, commitSha, treeSha};
  });
}
