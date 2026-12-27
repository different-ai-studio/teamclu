import { appRepoName, readGiteaConfig, repoOwnerFromRemote } from "../forge/gitea/client.js";
import type { Snapshot } from "./classify.js";
import type { Source } from "./evidence.js";

export async function readRepository(s: Source): Promise<Snapshot["repository"]> {
  if (!s.remote) return { state: "local" };
  const owner = repoOwnerFromRemote(s.remote);
  const config = s.hosted ? readGiteaConfig().config : null;
  if (s.hosted && !config) throw Error("inventory_forge_required");
  const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/.exec(s.remote);
  if (!s.hosted && !github) return { state: "unreadable" };
  const name = s.hosted ? appRepoName(s.appId) : github[2].replace(/\.git$/, "");
  if (
    !owner ||
    !/^[\w-][\w.-]*$/.test(owner) ||
    !/^[\w-][\w.-]*$/.test(name) ||
    (s.hosted && !s.remote.replace(/\.git$/, "").endsWith("/" + name))
  )
    return { state: "unreadable" };
  const root = (config ? config.url + "/api/v1" : "https://api.github.com") + "/repos/" + owner + "/" + name;
  async function get(path: string) {
    const res = await fetch(root + path, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: config ? { Authorization: "token " + config.token } : {},
    });
    if (res.status === 404) return null;
    if (!res.ok) throw Error();
    return res.json() as Promise<{
      full_name?: string;
      empty?: boolean;
      default_branch?: string;
      name?: string;
      commit?: { id?: string; sha?: string };
    }>;
  }
  try {
    const repo = await get("");
    if (repo?.full_name !== owner + "/" + name) return { state: "unreadable" };
    if (repo.empty === true) return { state: "empty" };
    const heads: Record<string, string> = Object.create(null);
    const branch = repo.default_branch;
    for (const ref of new Set(["main", branch])) {
      if (!ref || !/^[\p{L}\p{N}_.\/-]+$/u.test(ref) || ref === "." || ref.includes("..")) continue;
      const result = await get("/branches/" + encodeURIComponent(ref));
      const sha = result?.commit?.id ?? result?.commit?.sha;
      if (result?.name === ref && /^[a-f0-9]{40}$/.test(sha)) heads[ref] = sha;
    }
    return Object.keys(heads).length
      ? { state: "verified", defaultBranch: heads[branch] ? branch : null, heads }
      : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}
