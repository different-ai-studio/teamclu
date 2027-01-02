import { appManagementGate } from "../app-management-mode.js";
import type { AppEnvironmentRecord } from "../repository-contract.js";
import type { TeamCluForge } from "../teamclu-apps/forge.js";
import { isBindingRevision } from "./access.js";
import { validEnvironmentBranch } from "./create.js";

type Page = { items: (AppEnvironmentRecord & { frozen?: boolean })[] };
type Actor = {
  userId: string;
  service: { rpc(name: string, input: object): PromiseLike<any>; from(table: string): any };
  forge: Pick<TeamCluForge, "environmentBranches">;
};

const FORGE_BUDGET_MS = 5000;

async function withinBudget<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("forge timeout")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give an app's initial environment the default branch of its hosted
 * repository when it has none.
 *
 * The environment row is created with the app, before the repository holds a
 * commit, so its branch starts out null. Work sessions and environment deploys
 * both need one. Filling it on the first list that finds the branch covers new
 * and existing apps alike, and the branch is the one unscoped deploys use.
 *
 * The caller has already passed the list gate. The write goes through the
 * versioned branch gate, so its freeze, lifecycle and gateway checks apply and
 * a concurrent choice wins. That gate admits direct admins only. For other
 * callers who can write to the app, including delegated agents, it runs under
 * the app creator. The caller supplies nothing: the branch comes from the
 * forge and only an empty binding is filled.
 *
 * Best effort. True when the page may be stale and should be read again.
 */
export async function bindDefaultBranch(appId: string, page: Page, { userId, service, forge }: Actor,
  budgetMs = FORGE_BUDGET_MS): Promise<boolean> {
  const unbound = (page.items ?? []).filter(item =>
    item.branch === null && !item.frozen && isBindingRevision(item.bindingRevision));
  if (!unbound.length || !forge.environmentBranches) return false;
  // Listing stays open during maintenance; this write must pause with PATCH.
  if (appManagementGate()("PATCH", "/v1/apps/:appId/environments/:appEnvironmentId", "bearer")) return false;
  let attempted = false;
  try {
    const mapping = await service.from("app_environment_migrations")
      .select("initial_environment_id").eq("app_id", appId).eq("phase", "active").maybeSingle();
    const target = mapping.error ? undefined
      : unbound.find(item => item.appEnvironmentId === mapping.data?.initial_environment_id);
    if (!target) return false;

    let principal = userId;
    const gate = (operation: "inspect" | "patch", input: object) => service.rpc("manage_app_environment_branch", {
      p_caller_user_id: principal, p_app_id: appId, p_operation: operation,
      p_input: { appEnvironmentId: target.appEnvironmentId, expectedBindingRevision: target.bindingRevision, ...input },
    });
    // Inspect only requires some branch; it reads the remote and the revision.
    const probe = { branch: "main" };
    let seen = await gate("inspect", probe);
    if (seen.error?.code === "PT403") {
      const access = await service.rpc("app_access_for_user", { p_app_id: appId, p_user_id: userId });
      const level = access.error || !Array.isArray(access.data) ? null : access.data[0]?.level;
      if (level !== "write" && level !== "admin") return false;
      const app = await service.from("apps").select("created_by_user_id").eq("id", appId).maybeSingle();
      const creator = app.error ? null : app.data?.created_by_user_id;
      if (!creator || creator === userId) return false;
      principal = creator;
      seen = await gate("inspect", probe);
    }
    if (seen.error?.code === "PT409") return true;
    const evidence = seen.data;
    if (seen.error || !evidence?.remote?.remoteUrl) return false;

    const branch = await withinBudget((async () => {
      const git = await forge.environmentBranches({
        id: appId, git_remote_url: evidence.remote.remoteUrl, git_auth_kind: evidence.remote.authKind,
      });
      if (!git.defaultBranch || !git.repositoryId) return null;
      const repositoryId = await git.repositoryId();
      const name = await git.defaultBranch();
      if (!name || !validEnvironmentBranch(name) || !(await git.head(name))) return null;
      return repositoryId === await git.repositoryId() ? name : null;
    })(), budgetMs);
    if (!branch) return false;

    attempted = true;
    await gate("patch", { ...evidence, branch });
    return true;
  } catch {
    console.warn("Could not bind the default environment branch", appId);
    return attempted;
  }
}
