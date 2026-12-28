import { ApiError } from "../../http-utils.js";
import { expiredJitDeployKeyIds, jitDeployKeyIds } from "./deploy-key.js";
import { GITEA_AUTH_KIND, repoOwnerFromRemote, type GiteaClient } from "./client.js";

type ManagedApp = { id: string; git_remote_url: string | null; recycleBatchId?: string | null };
type RepoClient = Pick<GiteaClient, "listAllDeployKeys" | "deleteDeployKey"> & Partial<Pick<GiteaClient, "freezeIdentity">>;

async function listManagedApps(client: any, after: string, limit: number, signal: AbortSignal): Promise<ManagedApp[]> {
  // The forge's record of where each repo is (P3.3).
  let query = client.from("app_forge_repos").select("app_id, remote_url, apps!inner(recycle_batch_id)")
    .eq("auth_kind", GITEA_AUTH_KIND).order("app_id").limit(limit);
  if (after) query = query.gt("app_id", after);
  const { data, error } = await query.abortSignal(signal);
  if (error) throw error;
  return ((data ?? []) as { app_id: string; remote_url: string | null; apps: {recycle_batch_id:string|null} }[])
    .map((r) => ({ id: r.app_id, git_remote_url: r.remote_url, recycleBatchId:r.apps.recycle_batch_id }));
}

// Inventory every page, including fresh keys. Recheck the batch *after*
// listing, so a delayed retry cannot delete keys created after restoration.
export async function freezeDeployKeys(admin: any, repo: RepoClient, appId: string, batch: string, signal: AbortSignal) {
  if (!repo.freezeIdentity) throw Error("missing_repository_identity");
  const {provider,repository} = await repo.freezeIdentity(appId,signal);
  const bind = async (p_confirm:boolean) => {
    const ack = await admin.rpc("confirm_recycle_git_freeze", { p_app:appId, p_batch:batch,
      p_provider:provider,p_repository:repository,p_confirm });
    if (ack.error || ack.data !== true) throw new Error("Cannot verify repository freeze");
  };
  await bind(false);
  const keys = await repo.listAllDeployKeys(appId, signal);
  const { data, error } = await admin.from("apps").select("recycle_batch_id").eq("id", appId).maybeSingle();
  if (error) throw error;
  if (data?.recycle_batch_id !== batch) return 0;
  let removed = 0;
  for (const id of jitDeployKeyIds(keys)) {
    try {
      await repo.deleteDeployKey(appId, id, signal);
      removed++;
    } catch (e) {
      if (!(e instanceof ApiError && e.statusCode === 404)) throw e;
    }
  }
  if (jitDeployKeyIds(await repo.listAllDeployKeys(appId, signal)).length) {
    throw new Error("Cannot verify JIT key revocation");
  }
  const current = await repo.freezeIdentity(appId, signal);
  if (current.provider !== provider || current.repository !== repository) throw Error("repository_changed");
  await bind(true);
  return removed;
}

/** Resume a bounded sweep on each heartbeat. No new credential request is needed. */
export function makeDeployKeyExpirySweep({
  gitea,
  listApps = listManagedApps,
  now = Date.now,
  batchSize = 100,
}: {
  gitea: { owner: string; withOwner(owner: string): RepoClient };
  listApps?: typeof listManagedApps;
  now?: () => number;
  batchSize?: number;
}) {
  let after = "";
  let running = false;

  return async function sweep(client: unknown, deadline: number) {
    const result = { scanned: 0, revoked: 0, failed: 0 };
    if (running || deadline <= now()) return result;
    running = true;
    try {
      const signal = AbortSignal.timeout(Math.max(1, deadline - now()));
      let apps = await listApps(client, after, batchSize, signal);
      if (apps.length === 0 && after) {
        after = "";
        apps = await listApps(client, after, batchSize, signal);
      }
      for (const app of apps) {
        if (signal.aborted || now() >= deadline) break;
        const repo = gitea.withOwner(repoOwnerFromRemote(app.git_remote_url) ?? gitea.owner);
        result.scanned++;
        try {
          if (app.recycleBatchId) {
            const { data, error } = await (client as any).from("app_recycle_batches").select("id")
              .eq("app_id", app.id).eq("id", app.recycleBatchId).eq("state", "recycled")
              .eq("git_freeze_pending", true).abortSignal(signal).maybeSingle();
            if (error) throw error;
            if (data) result.revoked += await freezeDeployKeys(client, repo, app.id, app.recycleBatchId, signal);
            after = app.id;
            continue;
          }
          const keys = await repo.listAllDeployKeys(app.id, signal);
          for (const id of expiredJitDeployKeyIds(keys, now())) {
            try {
              await repo.deleteDeployKey(app.id, id, signal);
              result.revoked++;
            } catch (error) {
              if (!(error instanceof ApiError && error.statusCode === 404)) result.failed++;
              if (signal.aborted) break;
            }
          }
        } catch {
          result.failed++;
        }
        // A failing repo must not starve later ones. It is retried on the next pass.
        after = app.id;
      }
      return result;
    } finally {
      running = false;
    }
  };
}
