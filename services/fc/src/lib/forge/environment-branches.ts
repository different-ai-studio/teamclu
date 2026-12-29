import { ApiError } from "../http-utils.js";
import type { AppRepoRow } from "../app-platform/hooks.js";
import type { EnvironmentBranches } from "../teamclu-apps/forge-repos.js";
import { environmentUnavailable } from "../app-environments/resolve.js";
import { appRepoName, GITEA_AUTH_KIND, readGiteaConfig, repoOwnerFromRemote } from "./gitea/client.js";
import { matchesHost } from "./inventory.js";

export function environmentBranches(
  app: AppRepoRow, token?: string, env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch,
): EnvironmentBranches {
  const remote = app.git_remote_url ?? "";
  const hosted = app.git_auth_kind === GITEA_AUTH_KIND;
  const headers: Record<string,string> = { "Content-Type":"application/json" };
  let root: string;
  if (hosted) {
    const config = readGiteaConfig(env).config;
    const owner = repoOwnerFromRemote(remote);
    const fullName = owner + "/" + appRepoName(app.id);
    if (!config || !owner || !/^[\w-][\w.-]*$/.test(owner) ||
        !matchesHost(remote,fullName,config.url,env)) environmentUnavailable();
    root = config.url + "/api/v1/repos/" + fullName;
    headers.Authorization = "token " + config.token;
  } else {
    const match = /^https:\/\/github\.com\/([\w-]+)\/([\w-][\w.-]*?)(?:\.git)?$/.exec(remote);
    if (!match) throw new ApiError(409,"unsupported_remote","Unsupported application repository");
    root = "https://api.github.com/repos/" + match[1] + "/" + match[2];
    if (token) headers.Authorization = "Bearer " + token;
  }
  async function send(path: string, body?: object) {
    return request(root + path, { method:body ? "POST" : "GET", headers, redirect:"error",
      signal:AbortSignal.timeout(10000), body:body ? JSON.stringify(body) : undefined });
  }
  return {
    async head(branch) {
      const result = await send("/branches/" + encodeURIComponent(branch));
      if (result.status === 404) return null;
      if (!result.ok) environmentUnavailable();
      const ref = await result.json() as {name:string;commit?:{id?:string;sha?:string}};
      const sha = hosted ? ref?.commit?.id : ref?.commit?.sha;
      if (ref?.name !== branch || !sha || !/^[a-f0-9]{40}$/.test(sha)) environmentUnavailable();
      return sha;
    },
    async create(branch,sha) {
      if (!headers.Authorization) throw new ApiError(403,"forbidden","Repository write credential required");
      const result = hosted
        ? await send("/branches",{new_branch_name:branch,old_ref_name:sha})
        : await send("/git/refs",{ref:"refs/heads/" + branch,sha});
      if ([401,403].includes(result.status)) throw new ApiError(403,"forbidden","Repository write denied");
      if ([400,404,409,422].includes(result.status)) throw new ApiError(409,"branch_conflict","Cannot create branch");
      if (result.status !== 201) environmentUnavailable();
    },
  };
}
