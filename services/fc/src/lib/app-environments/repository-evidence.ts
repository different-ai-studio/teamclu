import { appRepoName, readGiteaConfig, repoOwnerFromRemote } from "../forge/gitea/client.js";
import type { Snapshot } from "./classify.js";
import type { Source } from "./evidence.js";

export type Lookup =
  | "untrusted_host"
  | "external"
  | "not_found"
  | "no_head"
  | "forbidden"
  | "timeout"
  | "server"
  | "transport"
  | "invalid_response";
export type RepositoryEvidence = Snapshot["repository"] & { reason?: Lookup };

function matchesHost(remote: string, fullName: string, api: string, env: NodeJS.ProcessEnv) {
  // A stored remote is evidence, never the address to send the bot token to.
  const normalized = remote.replace(/^git@([^/:]+):/, "ssh://git@$1/");
  if (!/^(ssh:\/\/git@|https?:\/\/)[\w.:-]+\/[\w./-]+$/.test(normalized) || normalized.includes("/../"))
    return false;
  const url = new URL(normalized);
  const path = url.pathname.replace(/\.git$/, "");
  // Only the deployment's own service hosts imply an SSH endpoint. A
  // historical alias authorizes exactly the configured transport and base.
  const primary = [api, env.GITEA_PUBLIC_URL].filter(Boolean).map((value) => new URL(value.trim()));
  if (
    url.protocol === "ssh:" &&
    path === "/" + fullName &&
    (!url.port || url.port === "22" || url.port === env.GITEA_SSH_PORT) &&
    primary.some((base) => url.hostname === base.hostname)
  )
    return true;
  const aliases = (env.APP_INVENTORY_FORGE_ALIASES ?? "").split(",").filter(Boolean);
  return [...primary, ...aliases.map((value) => new URL(value.trim()))].some(
    (base) =>
      url.protocol === base.protocol &&
      url.host === base.host &&
      path === base.pathname.replace(/\/+$/, "") + "/" + fullName,
  );
}

class ReadFailure extends Error {
  constructor(readonly reason: Lookup) {
    super("inventory_repository_unavailable");
  }
}
export async function readRepository(
  s: Source,
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
): Promise<RepositoryEvidence> {
  if (!s.remote) return { state: "local" };
  const config = s.hosted ? readGiteaConfig(env).config : null;
  if (s.hosted && !config) throw Error("inventory_forge_required");
  const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/.exec(s.remote);
  if (!s.hosted && !github) return { state: "unreadable", reason: "external" };
  const owner = repoOwnerFromRemote(s.remote);
  const name = s.hosted ? appRepoName(s.appId) : github[2].replace(/\.git$/, "");
  const fullName = owner + "/" + name;
  if (
    !owner ||
    !/^[\w-][\w.-]*$/.test(owner) ||
    !/^[\w-][\w.-]*$/.test(name) ||
    (config && !matchesHost(s.remote, fullName, config.url, env))
  )
    return { state: "unreadable", reason: "untrusted_host" };
  const root = (config ? config.url + "/api/v1" : "https://api.github.com") + "/repos/" + fullName;
  async function get(path: string) {
    const res = await request(root + path, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: config ? { Authorization: "token " + config.token } : {},
    });
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw new ReadFailure("forbidden");
    if (res.status >= 500) throw new ReadFailure("server");
    if (!res.ok) throw new ReadFailure("transport");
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
    if (repo === null) return { state: "unreadable", reason: "not_found" };
    if (repo?.full_name !== fullName) throw new ReadFailure("invalid_response");
    if (repo.empty === true) return { state: "empty" };
    const heads: Record<string, string> = Object.create(null);
    const branch = repo.default_branch;
    for (const ref of new Set(["main", branch])) {
      if (!ref || !/^[\p{L}\p{N}_.\/-]+$/u.test(ref) || ref === "." || ref.includes("..")) continue;
      const result = await get("/branches/" + encodeURIComponent(ref));
      if (result === null) continue;
      const sha = result?.commit?.id ?? result?.commit?.sha;
      if (result?.name !== ref || !/^[a-f0-9]{40}$/.test(sha)) throw new ReadFailure("invalid_response");
      heads[ref] = sha;
    }
    return Object.keys(heads).length
      ? { state: "verified", defaultBranch: heads[branch] ? branch : null, heads }
      : { state: "unreadable", reason: "no_head" };
  } catch (e) {
    return {
      state: "unreadable",
      reason:
        e instanceof ReadFailure
          ? e.reason
          : e instanceof Error && e.name === "TimeoutError"
            ? "timeout"
            : "transport",
    };
  }
}
