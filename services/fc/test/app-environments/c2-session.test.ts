import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Hono} from "hono";
import {registerApps} from "../../src/lib/routes/apps.js";
import {createHonoRouterAdapter} from "../../src/lib/hono-adapter.js";
import {promotionApply} from "../../src/lib/app-environments/request-apply.js";
import {makeEnvironmentManagementRepo} from "../../src/lib/app-environments/management.js";
import {mintAgentManagementGrant,verifyAgentManagementGrant} from "../../src/lib/agent-management-grant.js";

const userId=randomUUID(), daemon=randomUUID(),teamId=randomUUID();
const appId=randomUUID(),appEnvironmentId=randomUUID(),requestId=randomUUID();
const host={agentId:randomUUID(),sessionId:randomUUID(),deviceId:"device-1",hostGenerationId:"host-1"};
const path="/v1/apps/"+appId+"/environments/"+appEnvironmentId+"/requests/"+requestId+"/session/";

function fixture(){
  const api=new Hono();
  let active:any;
  const calls:string[]=[];
  async function rpc(name:string,{p_action:op,p_payload:p}:any){
    if(name==="app_promotion_execution"){assert.equal(op,"claim");assert.equal(Object.hasOwn(p,"grant"),false);calls.push(op);return {error:{code:"PT409"}};}
    assert.equal(name,"app_promotion_session");
    assert.equal(Object.hasOwn(p,"grant"),false);
    calls.push(op);
    if(p.userId!==(op==="verify"?daemon:userId))return {error:{code:"PT403"}};
    if(op==="issue"){
      active={assignment:{teamId,appId,environmentId:appEnvironmentId,requestId,userId,...host,
        executionId:p.executionId,generation:"1",attempt:1,digest:"a".repeat(64),privateMetadata:"not-for-the-client"},
        active:true,reachable:true,access:"prompt",authority:"approver",
        approvalExpiresAt:Date.now()+25000,executionExpiresAt:Date.now()+60000};
    }
    if(!active||active.assignment.executionId!==p.executionId)return {error:{code:"PT409"}};
    if(op==="revoke"){active=null;return {data:{revoked:true}};}
    return {data:active};
  }
  registerApps(createHonoRouterAdapter(api,{createAuthRepository:()=>({}),createRepository:({accessToken})=>
    ({[promotionApply]:async()=>assert.fail("claim denied"),...makeEnvironmentManagementRepo({forge:{},getCurrentUser:async()=>({data:{user:{id:accessToken}}}),
      serviceRoleClient:async()=>({rpc})})})}));
  const call=(op:string,body:any,caller=daemon,base=path)=>api.request(base+op,{method:"POST",
    headers:{authorization:"Bearer "+caller,"content-type":"application/json"},body:JSON.stringify(body)});
  return {call,calls,get row(){return active;}};
}

test("C2 identity-only grant is bounded by approval and accepts only its assigned agent",async t=>{
  const previous=process.env.AGENT_MANAGEMENT_GRANT_SECRET;
  t.after(()=>{if(previous===undefined)delete process.env.AGENT_MANAGEMENT_GRANT_SECRET;
    else process.env.AGENT_MANAGEMENT_GRANT_SECRET=previous;});
  const f=fixture();
  delete process.env.AGENT_MANAGEMENT_GRANT_SECRET;
  assert.equal((await f.call("issue",host,userId)).status,503);
  assert.deepEqual(f.calls,[]);
  process.env.AGENT_MANAGEMENT_GRANT_SECRET=randomUUID();
  assert.equal((await f.call("issue",host)).status,403);
  const issue=await f.call("issue",host,userId);
  assert.equal(issue.status,200);
  assert.match(issue.headers.get("cache-control")??"",/no-store/);
  const {executionId,grant,expiresAt}=await issue.json() as {executionId:string;grant:string;expiresAt:number};
  assert.ok(expiresAt<=f.row.approvalExpiresAt && expiresAt>Date.now());
  const claims=JSON.parse(Buffer.from(grant.split(".")[1],"base64url").toString());
  assert.equal(Object.hasOwn(claims.binding,"privateMetadata"),false);
  assert.ok(claims.exp-claims.iat<=60);
  const proof={...host,executionId,grant};
  assert.equal((await f.call("verify",proof,userId)).status,403);
  const result=await f.call("verify",proof);
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{verified:true,executionId,expiresAt});
  await assert.rejects(verifyAgentManagementGrant(grant));
  const other=await mintAgentManagementGrant({teamId,requesterActorId:randomUUID(),targetAgentId:host.agentId,scopes:["skills:install"],nonce:executionId});
  for(const field of Object.keys(proof)){
    const response=await f.call("verify",{...proof,[field]:field==="grant"?other.grant:randomUUID()});
    assert.equal(response.status,403,field);
    assert.ok(!(await response.text()).includes(grant));
  }
  for(const field of [appId,appEnvironmentId,requestId]){
    assert.equal((await f.call("verify",proof,daemon,path.replace(field,randomUUID()))).status,403);
  }
  for(const extra of [{userId},{action:"deploy"},{scope:"merge"}]){
    assert.equal((await f.call("verify",{...proof,...extra})).status,400);
  }
  f.row.access="view";
  assert.equal((await f.call("verify",proof)).status,403);
  f.row.access="prompt";
  f.row.assignment.attempt++;
  assert.equal((await f.call("verify",proof)).status,403);
  f.row.assignment.attempt--;
  f.row.executionExpiresAt=Date.now()-1;
  assert.equal((await f.call("verify",proof)).status,403);
  const next=await (await f.call("issue",host,userId)).json() as {executionId:string;grant:string};
  assert.equal((await f.call("verify",proof)).status,409);
  assert.deepEqual(await (await f.call("revoke",{executionId:next.executionId},userId)).json(),{revoked:true});
  assert.equal((await f.call("verify",{...host,executionId:next.executionId,grant:next.grant})).status,409);
});

test("only explicit execution tickets can reach the execution claim",async t=>{
  const previous=process.env.AGENT_MANAGEMENT_GRANT_SECRET;
  t.after(()=>{if(previous===undefined)delete process.env.AGENT_MANAGEMENT_GRANT_SECRET;else process.env.AGENT_MANAGEMENT_GRANT_SECRET=previous;});
  process.env.AGENT_MANAGEMENT_GRANT_SECRET=randomUUID();
  const f=fixture();
  const issue=async (extra:object)=>{
    const response=await f.call("issue",{...host,...extra},userId);
    assert.equal(response.status,200);
    const {executionId,grant}=await response.json() as {executionId:string;grant:string};
    return {...host,executionId,grant};
  };
  assert.equal((await f.call("execute",await issue({}))).status,403);
  const proof=await issue({purpose:"execute"});
  assert.equal((await f.call("execute",proof,userId)).status,403);
  assert.equal((await f.call("execute",{...proof,sessionId:randomUUID()})).status,403);
  assert.equal((await f.call("execute",{...proof,releaseId:randomUUID()})).status,400);
  assert.equal((await f.call("execute",{...proof,sql:"select 1"})).status,400);
  assert.equal((await f.call("execute",proof)).status,409);
  assert.equal(f.calls.filter(v=>v==="claim").length,1);
});
