import {randomUUID} from "node:crypto";
import {ApiError} from "../http-utils.js";
import {createPromotionForge,isHostedRepositoryId} from "../app-platform/deps.js";
import {appComputeAccount,resolveAppPlatform} from "../app-platform/index.js";
import {infraEnv} from "../app-platform/infra.js";
import {appsRegion} from "../app-platform/region.js";
import {resolveAppFunctionName,readFunctionNamingMode} from "../apps-function-identity.js";
import {parseAppDeployDeclaration} from "../provisioning/app-deploy.js";
import type {PromotionExecutionReceipt} from "../repository-contract.js";
import {environmentOperations,type EnvironmentOperations,type OperationFence} from "./operations.js";
import {assertFence,finalizeRequestHash} from "./fence.js";
import {checkBuildProof} from "./artifact-proof.js";
import {validArchiveSource} from "./archive-evidence.js";
import type {deploymentRelease} from "./deployment-release.js";
import {normalizeRelease} from "./releases.js";
import {environmentUnavailable} from "./resolve.js";
import {uuid} from "./inventory.js";

export const promotionApply = Symbol("apply approved release");
export type PromotionApplyInput = {
  admin:any; ops:EnvironmentOperations; fence:OperationFence; projection:any;
  release:Awaited<ReturnType<ReturnType<typeof deploymentRelease>["seal"]>>;
  declaration:unknown; migrations:unknown; requestHash:string;
};
type Execution = {
  appId:string; appEnvironmentId:string; requestId:string; executionId:string;
  userId:string; agentId:string; sessionId:string; deviceId:string; hostGenerationId:string;
};
function requireMatch(ok:unknown): asserts ok {
  if (!ok) throw new ApiError(409,"promotion_execution_conflict","Check the promotion request");
}

// Only the server may supply these inputs. Never accept a target, Git ref,
// migration, environment variable or archive from the invoking process.
export function checkedCandidate(row:any, scope:Execution) {
  const {request:r,declaration,migrations}=row;
  const s=r.snapshot;
  requireMatch(r.id===scope.requestId && r.appId===scope.appId && r.appEnvironmentId===scope.appEnvironmentId &&
    r.kind==="promotion" && r.state==="running" && uuid.test(r.releaseId) &&
    uuid.test(r.sourceEnvironmentId) && r.sourceEnvironmentId!==scope.appEnvironmentId &&
    r.sourceEnvironmentId===s.sourceEnvironmentId && uuid.test(row.userId));
  const manifest=normalizeRelease(row.manifest,scope.appId,r.sourceEnvironmentId);
  const {source,artifact,buildInputDigest,declarationDigest,migrationDigest}=manifest;
  requireMatch(artifact.kind==="zip" && artifact.digest===s.artifactDigest &&
    buildInputDigest===s.buildInputDigest && declarationDigest===s.declarationDigest &&
    migrationDigest===s.migrationDigest && source.commitSha===s.commitSha && source.treeSha===s.treeSha &&
    source.branch===s.sourceBranch && source.bindingRevision===s.sourceBindingRevision &&
    source.repositoryId===s.repositoryId && isHostedRepositoryId(source.repositoryId));
  checkBuildProof({declaration,migrations,buildProof:{commitSha:s.commitSha,treeSha:s.treeSha,
    artifactDigest:s.artifactDigest,buildInputDigest,declarationDigest,migrationDigest}},source,true);
  const {start}=parseAppDeployDeclaration(declaration);
  requireMatch(!start.healthCheckPath);
  // C1 cannot change stable scaling as part of the alias switch.
  if (s.targetDeploymentId) requireMatch((start.alwaysOn===true)===(row.projection.start_spec?.alwaysOn===true));
  const pin={requestId:r.id,repositoryId:s.repositoryId,sourceBranch:s.sourceBranch,
    targetBranch:s.targetBranch,sourceSha:s.commitSha,expectedTreeSha:s.treeSha,
    targetSha:r.targetSha,prNumber:r.forgeProof.prNumber};
  requireMatch(["open","contained"].includes(r.forgeProof.state) &&
    Object.entries(pin).every(([key,v])=>r.forgeProof[key]===v));
  return {pin,manifest,artifact};
}

export async function executePromotion(
  db:any, scope:Execution, apply:((input:PromotionApplyInput)=>Promise<void>)|undefined,
  forge=createPromotionForge, platform=resolveAppPlatform,
):Promise<PromotionExecutionReceipt> {
  const {appId,appEnvironmentId:environmentId,executionId}=scope;
  async function rpc(action:string,extra:object={}) {
    const {data,error}=await db.rpc("app_promotion_execution",{p_action:action,p_payload:{...scope,...extra}});
    if(error?.code==="PT403") throw new ApiError(403,"promotion_session_denied","Promotion denied");
    if(error?.code==="PT409" || error?.code==="23505") requireMatch(false);
    if(error || !data) environmentUnavailable();
    return data;
  }
  // Atomic compare-and-consume. A lost response must not trigger another merge.
  requireMatch(apply);
  const row=await rpc("claim");
  let failure:"review"|"hold"="review";
  try {
    const {pin,manifest,artifact}=checkedCandidate(row,scope);
    const {request:r,remote,projection:p}=row;
    requireMatch(p.id===appId && ["static_web","data_app"].includes(p.type));
    const env=infraEnv(p.infra_profile,process.env);
    const fcRegion=appsRegion(env);
    const fcFunctionName=resolveAppFunctionName({appId,slug:p.slug,appCode:p.app_code,
      functionNamingMode:readFunctionNamingMode(p.function_naming_mode),
      environmentCode:p.environment_code,fcFunctionName:p.fc_function_name});
    const archives=platform(p.infra_profile).platform?.objectStore.releaseArchives;
    const account=appComputeAccount(fcRegion,env);
    const attemptId=artifact.locator.split("/")[5];
    const key=artifact.locator.split("/").slice(3).join("/");
    requireMatch(account && archives && archives.region===fcRegion &&
      validArchiveSource(archives.bucket,key,artifact,{appId,attemptId}));
    // Refuse an overwritten source before merging. Do not recover into another attempt.
    const physical=await archives.resolve({account,appId,attemptId,artifact,
      beforeWrite:async()=>requireMatch(false)});
    const ossObjectName=physical.locator.split("/").slice(3).join("/");
    requireMatch(validArchiveSource(archives.bucket,ossObjectName,physical,{appId,attemptId}) &&
      physical.digest===artifact.digest && physical.crc64===artifact.crc64 && physical.size===artifact.size &&
      physical.locator===artifact.locator && physical.versionId===artifact.versionId);
    const git=forge({id:appId,git_remote_url:remote.remoteUrl,git_auth_kind:remote.authKind});
    const review=await git.review(pin);
    requireMatch(review && review.state===r.forgeProof.state && review.prNumber===pin.prNumber);
    const forgeProof=await git.merge(pin,async()=>{
      requireMatch((await rpc("before_merge")).allowed===true);
      failure="hold";
    });
    failure="hold";
    requireMatch(forgeProof && (forgeProof.state==="merged" || forgeProof.state==="contained"));
    await rpc("merged",{forgeProof});
    const token=randomUUID();
    const {data,error}=await db.rpc("prepare_promotion",{p_payload:{...scope,token,
      revision:pin.sourceSha,fcRegion,fcFunctionName}});
    requireMatch(!error && data);
    const {fence,projection,configRef}=data;
    requireMatch(fence.appId===appId && fence.environmentId===environmentId && fence.token===token &&
      fence.attemptId===executionId && projection.id===appId && projection.fc_function_name===fcFunctionName &&
      (projection.infra_profile??null)===(p.infra_profile??null) && configRef===r.snapshot.configRef);
    const admin=new Proxy(db,{get(target,key){
      if(key!=="rpc")return Reflect.get(target,key,target);
      return (name:string,params:object)=>dispatch.has(name)
        ? target.rpc("promotion_dispatch",{p_execution:scope,p_rpc:name,p_params:params})
        : target.rpc(name,params);
    }});
    const ops=environmentOperations(admin,row.userId,{appId,environmentId,mode:"active"});
    await assertFence(fence,admin);
    const release={manifest,promotionSourceId:r.sourceEnvironmentId,releaseId:r.releaseId,configRef,archiveEvidence:artifact,
      recovery:null,
      ossBucketName:archives.bucket,ossObjectName,image:undefined};
    await apply({admin,ops,fence,projection,release,declaration:row.declaration,migrations:row.migrations,
      requestHash:finalizeRequestHash({executionId,digest:r.digest,forgeProof,releaseId:r.releaseId})});
    const result=await rpc("released",{attemptId:executionId});
    requireMatch(result.state==="released" && result.id===scope.requestId);
    return {executionId,state:"released"};
  } catch {
    // Never retry an unacknowledged provider write or turn a merge into success.
    try { await rpc(failure); } catch { return {executionId,state:"hold"}; }
    return {executionId,state:failure};
  }
}
const dispatch=new Set(["assert_environment_fence","read_environment_deploy_target","environment_runtime_secret",
  "reserve_environment_storage","reserve_environment_database","reserve_environment_function",
  "fc_candidate","fc_switch","fc_alias_dispatch"]);
