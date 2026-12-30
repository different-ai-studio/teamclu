import {executePromotion, type PromotionApplyInput} from "./request-apply.js";
import {randomUUID} from "node:crypto";
import {SignJWT, jwtVerify} from "jose";
import {AGENT_GRANT_TTL_SECONDS, agentGrantSigningKey} from "../agent-management-grant.js";
import {ApiError} from "../http-utils.js";
import type {PromotionSessionCommand, PromotionSessionReceipt} from "../repository-contract.js";
import {promotionDeadline, type PromotionCheck, type Binding} from "./request-execution.js";
import {environmentUnavailable} from "./resolve.js";

// Reuse the Agent grant issuer, but a management grant must never authorize this RPC
// or vice versa. This ticket proves identity only, not a right to merge or deploy.
const issuer = "teamclu-fc";
const audience = "teamclu-promotion-session";
const typ = "teamclu-promotion-identity+jwt";
type Caller = {
  userId:string;
  service:{rpc(name:string,input:object):PromiseLike<{data:any;error?:{code?:string}}>};
};

function deny():never {
  throw new ApiError(403,"promotion_session_denied","Promotion session identity unavailable");
}

export async function promotionSession(
  {userId,service}:Caller, cmd:PromotionSessionCommand, apply?:(input:PromotionApplyInput)=>Promise<void>,
):Promise<PromotionSessionReceipt> {
  const {appId,appEnvironmentId,requestId,action} = cmd;
  const executionId = action === "issue" ? randomUUID() : cmd.executionId;
  const target = {appId,appEnvironmentId,requestId,executionId,userId};
  async function rpc(fields:object) {
    const {data,error} = await service.rpc("app_promotion_session",{p_action:action === "execute" ? "verify" : action,p_payload:{...target,...fields}});
    if (error?.code === "PT403" || error?.code === "PT404") deny();
    if (["PT409","55P03","23505","40001","55000"].includes(error?.code)) {
      throw new ApiError(409,"promotion_session_changed","Refresh the promotion session");
    }
    if (error || !data) environmentUnavailable();
    return data;
  }
  if (action === "revoke") {
    if ((await rpc({})).revoked !== true) environmentUnavailable();
    return {revoked:true};
  }
  const key = agentGrantSigningKey();
  const {agentId,sessionId,deviceId,hostGenerationId} = cmd;
  const host = {agentId,sessionId,deviceId,hostGenerationId};
  const expected = {...host,executionId,appId,environmentId:appEnvironmentId,requestId};
  function matches(binding:Binding) {
    return binding && Object.entries(expected).every(([k,v])=>binding[k] === v);
  }

  let signed:Binding | undefined;
  let end = Date.now() + AGENT_GRANT_TTL_SECONDS * 1000;
  if (action === "verify" || action === "execute") {
    try {
      const {payload} = await jwtVerify(cmd.grant,key,{
        algorithms:["HS256"],issuer,audience,typ,maxTokenAge:AGENT_GRANT_TTL_SECONDS,
        requiredClaims:["iat","exp","jti","sub"],
      });
      if (action === "execute" && payload.purpose !== "execute") deny();
      signed = payload.binding as Binding;
      if (payload.jti !== executionId || payload.sub !== agentId || !matches(signed)) deny();
      end = payload.exp! * 1000;
    } catch { deny(); }
  }

  // Never send the bearer grant to Postgres. The RPC authenticates the
  // human/agent independently and reloads the assignment for every check.
  const row:Pick<PromotionCheck, "assignment" | "access" | "authority" | "active" |
    "reachable" | "approvalExpiresAt" | "executionExpiresAt"> = await rpc(host);
  if (!matches(row.assignment) || (action === "issue" && row.assignment.userId !== userId)) deny();
  const now = Date.now();
  const deadline = await promotionDeadline(async()=>({
    ...row, runtime:signed ?? row.assignment, now,sessionExpiresAt:end,
    action:"verify",allowedActions:["verify"],
  }));
  if (!deadline) deny();
  const exp = Math.floor(deadline/1000);
  const expiresAt = exp*1000;
  if (expiresAt <= now) deny();
  if (action === "execute") return executePromotion(service,{...target,...host},apply);
  if (action === "verify") return {verified:true,executionId,expiresAt};
  // Only sign the contract fields. The JWT is readable by its holder.
  const {teamId,generation,attempt,digest} = row.assignment;
  const binding:Binding = {...expected,userId,teamId,generation,attempt,digest};
  const grant = await new SignJWT({binding,purpose:cmd.action === "issue" && cmd.purpose === "execute" ? "execute" : "verify"})
    .setProtectedHeader({alg:"HS256",typ}).setIssuer(issuer).setAudience(audience)
    .setSubject(agentId).setJti(executionId).setIssuedAt().setExpirationTime(exp).sign(key);
  return {executionId,grant,expiresAt};
}
