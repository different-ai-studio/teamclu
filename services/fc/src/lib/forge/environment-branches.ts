import { ApiError } from "../http-utils.js";
import type { AppRepoRow } from "../app-platform/hooks.js";
import type { EnvironmentBranches } from "../teamclu-apps/forge-repos.js";
import { environmentUnavailable } from "../app-environments/resolve.js";
import { appRepoName, GITEA_AUTH_KIND, readGiteaConfig, repoOwnerFromRemote } from "./gitea/client.js";
import { validEnvironmentBranch } from "../app-environments/create.js";
import { GIT_HTTPS_AUTH_KIND } from "./imported-http.js";
import { matchesHost } from "./inventory.js";

export function isEnvironmentRepositoryId(value: unknown): value is string {
  return typeof value === "string" && /^(github|gitea:[A-Za-z0-9.:-]+):[1-9][0-9]*$/.test(value);
}

export function isHostedRepositoryId(value: unknown): boolean {
  return typeof value === "string" && isEnvironmentRepositoryId(value) && value.startsWith("gitea:");
}

/** Only use the platform credential against a validated, managed app remote. */
export function managedRepository(app: AppRepoRow, env: NodeJS.ProcessEnv) {
  const config = readGiteaConfig(env).config;
  const remote = app.git_remote_url ?? "";
  const owner = repoOwnerFromRemote(remote);
  const fullName = owner + "/" + appRepoName(app.id);
  if (app.git_auth_kind !== GITEA_AUTH_KIND || !config || !owner || !/^[\w-][\w.-]*$/.test(owner) ||
      !matchesHost(remote,fullName,config.url,env)) environmentUnavailable();
  return {
    fullName, namespace: "gitea:" + new URL(env.GITEA_PUBLIC_URL || config.url).host,
    root: config.url + "/api/v1/repos/" + fullName,
    api: config.url + "/api/v1", authorization: "token " + config.token,
  };
}

export function environmentBranches(
  app: AppRepoRow, token?: string, env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch,
): EnvironmentBranches {
  const remote = app.git_remote_url ?? "";
  const hosted = app.git_auth_kind === GITEA_AUTH_KIND;
  const headers: Record<string,string> = { "Content-Type":"application/json" };
  let root: string;
  let fullName: string;
  let namespace: string;
  if (hosted) {
    const repo = managedRepository(app, env);
    ({ fullName, namespace, root } = repo);
    headers.Authorization = repo.authorization;
  } else {
    const match = /^https:\/\/github\.com\/([\w-]+)\/([\w-][\w.-]*?)(?:\.git)?$/.exec(remote);
    if (!match) throw new ApiError(409,"unsupported_remote","Unsupported application repository");
    if (app.git_auth_kind === GIT_HTTPS_AUTH_KIND && !token) environmentUnavailable();
    fullName = match[1] + "/" + match[2];
    namespace = "github";
    root = "https://api.github.com/repos/" + fullName;
    if (token) headers.Authorization = "Bearer " + token;
  }
  async function send(path: string, body?: object) {
    return request(root + path, { method:body ? "POST" : "GET", headers, redirect:"error",
      signal:AbortSignal.timeout(10000), body:body ? JSON.stringify(body) : undefined });
  }
  function parseRef(ref: {name?:string; commit?:{id?:string;sha?:string}}) {
    const sha = hosted ? ref?.commit?.id : ref?.commit?.sha;
    if (typeof ref?.name !== "string" || !validEnvironmentBranch(ref.name)
        || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) environmentUnavailable();
    return {name:ref.name, sha};
  }
  async function get(path: string, allowMissing = false) {
    const result = await send(path);
    if (allowMissing && result.status === 404) return null;
    if ([401,403].includes(result.status)) throw new ApiError(403,"forbidden","Repository read denied");
    if (!result.ok) environmentUnavailable();
    return result;
  }
  return {
    async list(cursor = "1") {
      if (!/^[1-9][0-9]{0,6}$/.test(cursor)) throw new ApiError(400,"validation_failed","Invalid branch cursor");
      const result = await get("/branches?page=" + cursor + (hosted ? "&limit=30" : "&per_page=30"));
      const rows = await result.json();
      if (!Array.isArray(rows) || rows.length > 30) environmentUnavailable();
      const items = rows.map(parseRef);
      // A Link header is only a continuation hint, never a request target.
      const link = result.headers.get("link");
      const more = link ? /;\s*rel="?next"?(?:[,;\s]|$)/i.test(link) : items.length === 30;
      return {items, nextCursor:more ? String(Number(cursor)+1) : null};
    },
    async repositoryId() {
      const repo = await (await get("")).json() as {id:number; full_name:string};
      if (!Number.isSafeInteger(repo?.id) || repo.id <= 0 || repo.full_name !== fullName) environmentUnavailable();
      const id = namespace + ":" + repo.id;
      if (!isEnvironmentRepositoryId(id)) environmentUnavailable();
      return id;
    },
    ...(hosted && { async defaultBranch() {
      const repo = await (await get("")).json() as {full_name?:string; default_branch?:string; empty?:boolean};
      if (repo?.full_name !== fullName) environmentUnavailable();
      const branch = repo.default_branch;
      return !repo.empty && typeof branch === "string" && validEnvironmentBranch(branch) ? branch : null;
    } }),
    async tree(commitSha) {
      if (!/^[a-f0-9]{40}$/.test(commitSha)) environmentUnavailable();
      type Tree = {tree?:{sha?:string}};
      const row = await (await get("/git/commits/" + commitSha)).json() as Tree & {sha:string;commit?:Tree};
      const treeSha = (hosted ? row?.commit : row)?.tree?.sha;
      if (row?.sha !== commitSha || typeof treeSha !== "string" || !/^[a-f0-9]{40}$/.test(treeSha)) environmentUnavailable();
      return treeSha;
    },
    async head(branch) {
      if (!validEnvironmentBranch(branch)) environmentUnavailable();
      const result = await get("/branches/" + encodeURIComponent(branch), true);
      if (!result) return null;
      const ref = parseRef(await result.json());
      if (ref.name !== branch) environmentUnavailable();
      return ref.sha;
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
