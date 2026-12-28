import {
  appRepoName,
  GITEA_AUTH_KIND,
  giteaOrgName,
  isTeamCluOrgOwner,
  repoOwnerFromRemote,
  type GiteaConfig,
} from "./client.js";
import { readForgeApp } from "../../teamclu-apps/forge-repos.js";

export const COPY_TEAM = "app-copy-managed-source-reader";
const previousName = "app-copy-source-reader";
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type Team = {
  id: number;
  name: string;
  permission: string;
  units: string[];
  units_map: Record<string, string>;
  includes_all_repositories: boolean;
  can_create_org_repo: boolean;
};
type User = { login: string; id: number; is_admin: boolean };
type Repo = {
  id: number;
  full_name: string;
  private: boolean;
  archived: boolean;
  empty: boolean;
  ssh_url: string;
  permissions?: { pull: boolean; push: boolean; admin: boolean };
};

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error("copy reader: " + reason);
}

function safeTeam(team: Team) {
  check(
    Number.isSafeInteger(team.id) &&
      team.id > 0 &&
      [COPY_TEAM, previousName].includes(team.name) &&
      team.includes_all_repositories === false &&
      team.can_create_org_repo === false &&
      ["none", "read"].includes(team.permission) &&
      team.units?.length === 1 &&
      team.units[0] === "repo.code" &&
      Object.keys(team.units_map ?? {}).length === 1 &&
      team.units_map["repo.code"] === "read",
    "unsafe team",
  );
}

export function makeCopyReader(config: GiteaConfig, env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  const token = env.GITEA_APP_COPY_READ_TOKEN?.trim();
  const login = env.GITEA_APP_COPY_READ_LOGIN?.trim();
  const userId = Number(env.GITEA_APP_COPY_READ_ID);
  // An existing copy token alone must never opt a deployment into new grants.
  if (!login && !env.GITEA_APP_COPY_READ_ID) return undefined;
  // No cutoff means no automatic new grants. Backfill approval is tied to
  // immutable Gitea repo ids as well as the expected owner and app name.
  const since = env.GITEA_APP_COPY_READ_SINCE?.trim() ?? "";
  const cutoff = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(since) ? Date.parse(since) : NaN;
  const approved = new Set((env.GITEA_APP_COPY_READ_REPOS ?? "").split(",").map((entry) => entry.trim()));
  const matches = (user: User) => user.login === login && user.id === userId && user.is_admin === false;

  function api(signal: AbortSignal) {
    async function call(path: string, method = "GET", body?: unknown, reader = false) {
      const res = await request(config.url + "/api/v1" + path, {
        method,
        signal,
        redirect: "error",
        headers: { Authorization: "token " + (reader ? token : config.token), "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      check(res.ok || res.status === 404, method + " " + res.status);
      return res;
    }
    async function get<T>(path: string, reader = false): Promise<T> {
      const res = await call(path, "GET", undefined, reader);
      check(res.ok, "missing resource");
      return (await res.json()) as T;
    }
    async function list<T>(path: string) {
      const result: T[] = [];
      for (let page = 1; page <= 200; page++) {
        const items = await get<T[]>(path + "?limit=50&page=" + page);
        check(Array.isArray(items), "bad list");
        if (!items.length) return result;
        result.push(...items);
      }
      throw Error("copy reader: incomplete list");
    }
    async function find(owner: string) {
      const teams = (await list<Team>("/orgs/" + owner + "/teams")).filter((t) =>
        [COPY_TEAM, previousName].includes(t.name),
      );
      check(teams.length <= 1, "ambiguous team");
      const team = teams[0];
      if (team) safeTeam(team);
      return team;
    }
    return { get, call, list, find };
  }

  async function verifyIdentity(signal: AbortSignal) {
    check(
      login &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(login) &&
        !/^u[0-9a-f]{32}$/i.test(login) &&
        !/(^|[-_.])qa([-_.]|$)/i.test(login) &&
        Number.isSafeInteger(userId) &&
        userId > 0 &&
        token &&
        token !== config.token,
      "invalid configuration",
    );
    const { get } = api(signal);
    check(matches(await get<User>("/user", true)), "identity mismatch");
  }

  async function sync(admin: any, appId: string, signal: AbortSignal) {
    if (!uuid.test(appId)) return;
    const record = await readForgeApp(admin, appId);
    if (record?.git_auth_kind !== GITEA_AUTH_KIND || !record.git_remote_url) return;
    const { data: app, error } = await admin
      .from("apps")
      .select("id, org_id, provision_status, created_at, slug, name")
      .eq("id", appId)
      .maybeSingle();
    if (error) throw error;
    if (app?.provision_status !== "ready" || !uuid.test(app.org_id)) return;
    if ([app.slug, app.name].some((value) => /^qa-a1-copy/i.test(value ?? ""))) return;
    const owner = repoOwnerFromRemote(record.git_remote_url);
    const name = appRepoName(appId);
    if (
      !owner ||
      !/^[\w-]+$/.test(owner) ||
      (owner !== config.owner && owner !== giteaOrgName(app.org_id)) ||
      !record.git_remote_url.endsWith("/" + name + ".git")
    )
      return;
    const deleting = async () => {
      const result = await admin
        .from("app_lifecycle_operations")
        .select("id")
        .eq("app_id", appId)
        .eq("kind", "delete")
        .maybeSingle();
      if (result.error) throw result.error;
      return !!result.data;
    };
    if (await deleting()) return;
    await verifyIdentity(signal);
    const { call, get, list, find } = api(signal);
    const full = owner + "/" + name;
    const path = "/repos/" + full;
    const repo = await get<Repo>(path);
    check(
      repo.full_name === full &&
        repo.private === true &&
        repo.archived === false &&
        repo.empty === false &&
        Number.isSafeInteger(repo.id) &&
        repo.id > 0 &&
        repo.ssh_url === record.git_remote_url,
      "ineligible repo",
    );
    const canGrant = Date.parse(app.created_at) >= cutoff || approved.has(full + "#" + repo.id);
    function verify(r: Repo) {
      check(
        r.id === repo.id &&
          r.full_name === full &&
          r.private === true &&
          r.archived === false &&
          r.permissions?.pull === true &&
          r.permissions.push === false &&
          r.permissions.admin === false,
        "effective access",
      );
    }
    const before = await call(path, "GET", undefined, true);
    if (before.ok) verify((await before.json()) as Repo);
    if (!canGrant && !before.ok) return;
    let team = await find(owner);
    if (!canGrant && !team) return;
    if (!team) {
      // A concurrent creator or a lost response is resolved by re-reading the org.
      try {
        await call("/orgs/" + owner + "/teams", "POST", {
          name: COPY_TEAM,
          units_map: { "repo.code": "read" },
          includes_all_repositories: false,
          can_create_org_repo: false,
        });
      } catch {
        signal.throwIfAborted();
      }
      team = await find(owner);
      check(team, "team creation failed");
    }
    const prefix = "/teams/" + team.id;
    const members = () => list<User>(prefix + "/members");
    const onlyReader = (users: User[]) =>
      check(users.length === 1 && matches(users[0]), "unexpected team membership");
    const users = await members();
    if (!users.length) {
      check(canGrant, "unapproved membership");
      // Never restore a missing member into a team with unreviewed existing grants.
      check(!(await list<Repo>(prefix + "/repos")).length, "orphaned grants");
      check((await call(prefix + "/members/" + login, "PUT")).ok, "missing team");
      onlyReader(await members());
    } else onlyReader(users);
    const link = prefix + "/repos/" + full;
    const binding = await call(link);
    if (binding.ok) {
      check(((await binding.json()) as Repo).id === repo.id, "wrong team repo");
      check(before.ok, "reader cannot pull");
      return;
    }
    if (!canGrant || (await deleting())) return;
    try {
      check((await call(link, "PUT")).ok, "attach failed");
      check((await find(owner))?.id === team.id, "team changed");
      onlyReader(await members());
      check((await get<Repo>(link)).id === repo.id, "binding not visible");
      verify(await get<Repo>(path, true));
      check(
        !(await deleting()) && (await readForgeApp(admin, appId))?.git_remote_url === record.git_remote_url,
        "repository retired during grant",
      );
    } catch (error) {
      // A lost PUT response may still have installed the grant. Never remove
      // a replacement repo reusing the old path.
      const cleanup = api(AbortSignal.timeout(3000));
      const observed = await cleanup.call(link);
      if (observed.ok && ((await observed.json()) as Repo).id === repo.id) {
        await cleanup.call(link, "DELETE");
        check((await cleanup.call(link)).status === 404, "rollback failed");
      }
      throw error;
    }
  }

  // Check independently of bulk collaborator cleanup. A failed collaborator
  // DELETE must not strand the platform reader on a renamed private repo.
  async function detach(owner: string, appId: string, signal: AbortSignal) {
    if (!uuid.test(appId) || !/^[\w-]+$/.test(owner) || (owner !== config.owner && !isTeamCluOrgOwner(owner)))
      return;
    const { call, find } = api(signal);
    const team = await find(owner);
    if (!team) return;
    const full = owner + "/" + appRepoName(appId);
    const link = "/teams/" + team.id + "/repos/" + full;
    const binding = await call(link);
    if (!binding.ok) return;
    check(((await binding.json()) as Repo).full_name === full, "unexpected repo during cleanup");
    await call(link, "DELETE");
    check((await call(link)).status === 404, "detach failed");
  }

  // Coalesce overlapping calls on this reader instance.
  const pending = new Map<string, Promise<void>>();
  return {
    verifyIdentity,
    detach,
    sync(admin: any, appId: string, signal: AbortSignal) {
      const active = pending.get(appId);
      if (active) return active;
      const task = sync(admin, appId, signal).finally(() => pending.delete(appId));
      pending.set(appId, task);
      return task;
    },
  };
}
export type CopyReader = ReturnType<typeof makeCopyReader>;

// Separate cursor and deadline: membership churn or a slow legacy owner must
// not consume the business sync's budget or suppress the next reader repair.
export function makeReaderSweep(sync: CopyReader["sync"]) {
  let after = "";
  let running = false;
  return async (admin: any, deadline: number) => {
    const result = { scanned: 0, failed: 0 };
    if (running || Date.now() >= deadline) return result;
    running = true;
    try {
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      let query = admin
        .from("app_forge_repos")
        .select("app_id")
        .eq("auth_kind", GITEA_AUTH_KIND)
        .order("app_id")
        .limit(100);
      if (after) query = query.gt("app_id", after);
      const { data, error } = await query.abortSignal(signal);
      if (error) throw error;
      for (const row of data) {
        if (signal.aborted || Date.now() >= deadline) return result;
        result.scanned++;
        try {
          await sync(admin, row.app_id, signal);
        } catch {
          result.failed++;
          console.warn("[copy-reader] repair failed", row.app_id);
        }
        after = row.app_id;
      }
      if (data.length < 100) after = "";
      return result;
    } finally {
      running = false;
    }
  };
}
