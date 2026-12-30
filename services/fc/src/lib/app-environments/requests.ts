import { managedRepository } from "../forge/environment-branches.js";
import type { AppRepoRow } from "../app-platform/hooks.js";
import { ApiError } from "../http-utils.js";
import type { ChangeRequestCommand } from "../repository-contract.js";
import { createPromotionForge, type PromotionPin } from "../forge/promotion.js";
import type { TeamCluForge } from "../teamclu-apps/forge.js";
import { environmentUnavailable } from "./resolve.js";
import { uuid } from "./inventory.js";

type Caller = {
  userId: string;
  service: {rpc(name:string, input:object): PromiseLike<{data:any;error?:{code?:string}}>};
  forge: Pick<TeamCluForge,"environmentBranches">;
};
function stale(): never {
  throw new ApiError(409,"app_change_conflict","Refresh the application change request");
}

// Gitea authenticates the viewer itself. Do not proxy a privileged code diff or
// turn a private API origin into a Desktop link.
export function requestReviewLinks(app:AppRepoRow, row:any, env:NodeJS.ProcessEnv = process.env) {
  const links:{live?:string;pull?:string} = {};
  if (!env.GITEA_PUBLIC_URL || row.kind !== "promotion") return links;
  try {
    const base = new URL(env.GITEA_PUBLIC_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return links;
    const {fullName,namespace} = managedRepository(app,env);
    const {repositoryId,targetCommitSha,commitSha} = row.snapshot;
    if (!repositoryId.startsWith(namespace + ":")) return links;
    const root = base.href.replace(/\/+$/, "") + "/" + fullName;
    const number = row.forgeProof?.prNumber;
    if (Number.isSafeInteger(number) && number > 0) links.pull = root + "/pulls/" + number;
    if ([targetCommitSha,commitSha].every(s=>typeof s === "string" && /^[a-f0-9]{40}$/.test(s))) {
      links.live = root + "/compare/" + targetCommitSha + ".." + commitSha;
    }
  } catch { return {}; }
  return links;
}

export async function appChangeRequest(
  actor: Caller, command: ChangeRequestCommand, promotionForge = createPromotionForge,
) {
  const {appId,appEnvironmentId,action,...input} = command;
  const {userId,service} = actor;
  const target = {appId,appEnvironmentId,userId};
  async function rpc(op:string,fields:object) {
    const {data,error} = await service.rpc("app_change_request",{
      p_action:op, p_payload:{...fields,...target},
    });
    if (error) {
      if (error.code === "PT400") throw new ApiError(400,"validation_failed","Invalid request");
      if (error.code === "PT403") throw new ApiError(403,"forbidden","Change request denied");
      if (error.code === "PT404") throw new ApiError(404,"not_found","Change request unavailable");
      if (["PT409","55P03","40001","23505","55000"].includes(error.code)) stale();
      environmentUnavailable();
    }
    if (!data || typeof data !== "object") environmentUnavailable();
    if (op !== "list" && (data.appId !== appId || data.appEnvironmentId !== appEnvironmentId ||
        typeof data.id !== "string" || !uuid.test(data.id) ||
        ("requestId" in fields && fields.requestId !== data.id))) environmentUnavailable();
    return data;
  }

  // Never unlock protected targets before scoped execution and recovery are available.
  if (action === "policy") throw new ApiError(409,"policy_unavailable","Protection setup unavailable");
  if (action === "list") {
    const page = await rpc("list",{});
    if (!Array.isArray(page.items) || page.items.some(r => r?.appId !== appId ||
        r?.appEnvironmentId !== appEnvironmentId)) environmentUnavailable();
    const app = page.items.length ? await repository().catch(() => null) : null;
    const items = app ? page.items.map(row => ({...row,reviewLinks:requestReviewLinks(app,row)})) : page.items;
    return {...page,items,canEditPolicy:false};
  }
  if (action === "detail") return rpc(action,input);

  async function repository() {
    const {data,error} = await service.rpc("app_change_request",{
      p_action:"remote",p_payload:target,
    });
    if (error || data?.appId !== appId || data.appEnvironmentId !== appEnvironmentId ||
        !data.remote?.remoteUrl) environmentUnavailable();
    return {id:appId,git_remote_url:data.remote.remoteUrl,git_auth_kind:data.remote.authKind};
  }
  function pin(row:any): PromotionPin {
    const s = row.snapshot;
    return {requestId:row.id,repositoryId:s.repositoryId,sourceBranch:s.sourceBranch,
      targetBranch:s.targetBranch,sourceSha:s.commitSha,expectedTreeSha:s.treeSha,
      targetSha:row.targetSha,prNumber:row.forgeProof?.prNumber ?? null};
  }
  function withdrawn(row:any) {
    return row.kind === "promotion" && (row.state === "cancelled" || row.state === "rejected");
  }
  async function reconcile(row:any) {
    // A terminal decision can commit while Gitea is creating the PR, before
    // attach stores its number. The persisted request pin still identifies it.
    if (row.targetSha) {
      try { await promotionForge(await repository()).close(pin(row)); }
      catch { return {...row,prCleanupPending:true}; }
    }
    return row;
  }
  if (command.action === "decide" && command.decision !== "approve") {
    const result = await rpc("decide",input);
    if (!withdrawn(result) || result.state !== (command.decision === "cancel" ? "cancelled" : "rejected")) stale();
    return reconcile(result);
  }

  try {
    if (command.action === "decide") {
      const row = await rpc("detail",{requestId:command.requestId});
      if (row.state !== "pending" || row.kind !== "promotion" || !row.forgeProof) stale();
      const review = await promotionForge(await repository()).review(pin(row));
      if (!review || review.state !== row.forgeProof.state ||
          review.prNumber !== row.forgeProof.prNumber) stale();
      return await rpc("decide",input);
    }
    let row = await rpc("submit",input);
    if (row.forgeProof || !["pending","ready"].includes(row.state)) return row;
    const app = await repository();
    const forge = promotionForge(app);
    const requestId = row.id;
    if (!row.targetSha) {
      const git = await actor.forge.environmentBranches?.(app);
      if (!git?.repositoryId || await git.repositoryId() !== row.snapshot.repositoryId) stale();
      const targetSha = await git.head(row.snapshot.targetBranch);
      if (!targetSha) stale();
      row = await rpc("pin",{requestId,targetSha});
    }
    try {
      const proof = await forge.prepare(pin(row));
      if (!proof || proof.state === "merged") stale();
      return await rpc("attach",{requestId,forgeProof:proof});
    } catch (error) {
      // A lost attach response can also mean success. Only a scoped, persisted
      // withdrawal permits cleanup, never an exception or an optimistic local pin.
      const current = await rpc("detail",{requestId}).catch(() => null);
      if (current && withdrawn(current)) return reconcile(current);
      throw error;
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    environmentUnavailable();
  }
}
