import {test} from "node:test";
import assert from "node:assert/strict";
import {Hono} from "hono";
import {registerApps} from "../../src/lib/routes/apps.js";
import {createHonoRouterAdapter} from "../../src/lib/hono-adapter.js";
const id = (n: number) => "10000000-0000-4000-8000-00000000000"+n;
const appId=id(1), appEnvironmentId=id(2), requestId=id(3);
const submit={kind:"promotion",sourceEnvironmentId:id(4),releaseId:id(5),markdown:"Review",idempotencyKey:"submit-1"};
const path="/v1/apps/"+appId+"/environments/"+appEnvironmentId+"/requests";
function setup(){
  const api=new Hono();
  const calls:unknown[]=[];
  const repository={async appChangeRequest(input:unknown){calls.push(input);return {id:requestId};}};
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const call=(method:string,suffix:string,body?:unknown)=>api.request(path+suffix,{
    method,headers:{authorization:"Bearer fixture","content-type":"application/json"},body:JSON.stringify(body)
  });
  return {calls,call};
}
test("C2 uses only route targets, rejects caller proofs and extra selectors",async()=>{
  const {calls,call}=setup();
  assert.equal((await call("GET","")).status,200);
  assert.equal((await call("POST","",submit)).status,200);
  const suffix="/"+requestId+"/decision";
  const approve={decision:"approve",reason:"ok"};
  assert.equal((await call("POST",suffix,approve)).status,200);
  assert.deepEqual(calls,[
    {action:"list",appId,appEnvironmentId},
    {action:"submit",appId,appEnvironmentId,...submit},
    {action:"decide",appId,appEnvironmentId,requestId,...approve}
  ]);
  for(const extra of [{userId:id(9)},{forgeProof:{}},{action:"attach"},{sourceEnvironmentId:appEnvironmentId},{kind:"configuration"},{markdown:" "}])
    assert.equal((await call("POST","",{...submit,...extra})).status,400);
  assert.equal((await call("POST",suffix,{...approve,actorId:id(7)})).status,400);
  assert.equal((await call("GET","?appEnvironmentId="+id(7))).status,400);
  assert.equal(calls.length,3);
});

import {makeEnvironmentManagementRepo} from "../../src/lib/app-environments/management.js";
function fixture() {
  const events:string[]=[];
  const request:any={id:requestId,appId,appEnvironmentId,kind:"promotion",state:"pending",snapshot:{
    repositoryId:"gitea:example.test:7",sourceBranch:"test",targetBranch:"main",
    commitSha:"a".repeat(40),treeSha:"b".repeat(40)
  }};
  const service={async rpc(name:string,args:any){
    assert.equal(name,"app_change_request");
    const {p_action:action,p_payload:p}=args;
    assert.equal(p.userId,id(8));
    if(action==="remote"){
      assert.deepEqual(p,{appId,appEnvironmentId,userId:id(8)});
      return {data:{appId,appEnvironmentId,remote:{remoteUrl:"synthetic",authKind:"gitea_deploy_key"}}};
    }
    events.push(action);
    if(action==="policy") return {data:{...p,revision:p.expectedRevision+1,protected:p.mode!=="direct"}};
    if(action==="pin") request.targetSha=p.targetSha;
    if(action==="attach") {
      if(request.state!=="pending")return {data:null,error:{code:"PT409"}};
      request.forgeProof=p.forgeProof;
    }
    if(action==="decide") request.state=p.decision==="approve"?"ready":p.decision==="reject"?"rejected":"cancelled";
    return {data:{...request}};
  }};
  const adapter={
    async prepare(pin:any){events.push("prepare");return {...pin,prNumber:1,state:"open",mergeSha:null};},
    async review(pin:any){events.push("review");return {...pin,state:"open",mergeSha:null};},
    async close(_pin:any){events.push("close");}
  };
  const repo=makeEnvironmentManagementRepo({
    getCurrentUser:async()=>({data:{user:{id:id(8)}}}),serviceRoleClient:async()=>service,
    forge:{environmentBranches:async()=>({repositoryId:async()=>request.snapshot.repositoryId,
      head:async()=> "c".repeat(40)}) as any}, promotionForge:()=>adapter as any,
  });
  return {events,request,repo,adapter};
}
const command={action:"submit" as const,appId,appEnvironmentId,...submit,kind:"promotion" as const};
const decision={action:"decide" as const,appId,appEnvironmentId,requestId,decision:"approve" as const,reason:"ok"};
test("submission pins target before PR creation and approval reviews the exact receipt",async()=>{
  const {events,request,repo}=fixture();
  await repo.appChangeRequest(command);
  assert.deepEqual(events,["submit","pin","prepare","attach"]);
  assert.equal(request.forgeProof.sourceSha,request.snapshot.commitSha);
  await repo.appChangeRequest(command);
  await repo.appChangeRequest(decision);
  assert.deepEqual(events.slice(4),["submit","detail","review","decide"]);
});
test("drift prevents approval and cancellation only closes the bound PR after DB decision",async()=>{
  const {events,repo,adapter}=fixture();
  await repo.appChangeRequest(command);
  adapter.review=async()=>{throw new Error("private");};
  await assert.rejects(repo.appChangeRequest(decision),e=>!String(e).includes("private"));
  assert.equal(events.includes("decide"),false);
  await repo.appChangeRequest({...decision,decision:"cancel"});
  assert.deepEqual(events.slice(-2),["decide","close"]);
});

import {requestReviewLinks} from "../../src/lib/app-environments/requests.js";
test("review links use the public forge with immutable commits, no credentials or guessed baseline",()=>{
  const env={GITEA_PUBLIC_URL:"https://forge.test",GITEA_URL:"https://forge.test",GITEA_OWNER:"owner",GITEA_TOKEN:"fixture"};
  const root="owner/tc-app-"+appId;
  const app={id:appId,git_remote_url:"git@forge.test:"+root+".git",git_auth_kind:"gitea_deploy_key"};
  const row=fixture().request;
  row.snapshot.targetCommitSha="d".repeat(40);
  row.snapshot.repositoryId="gitea:forge.test:7";
  row.forgeProof={prNumber:9};
  const base="https://forge.test/"+root;
  assert.deepEqual(requestReviewLinks(app,row,env),{pull:base+"/pulls/9",live:base+"/compare/"+row.snapshot.targetCommitSha+".."+row.snapshot.commitSha});
  row.snapshot.targetCommitSha=null;
  assert.deepEqual(requestReviewLinks(app,row,env),{pull:base+"/pulls/9"});
  assert.deepEqual(requestReviewLinks(app,row,{...env,GITEA_PUBLIC_URL:"https://user:token@forge.test"}),{});
});

test("policy uses environment admins and rejects a supplied approver list",async()=>{
  const {events,repo}=fixture();
  const input={expectedRevision:0,mode:"approval_required" as const,sourceEnvironmentIds:[id(4)]};
  const policy=await repo.appChangeRequest({action:"policy",appId,appEnvironmentId,...input});
  assert.equal(policy.protected,true);
  assert.deepEqual(events,["policy"]);
  const {call}=setup();
  assert.equal((await call("PUT","/policy",input)).status,200);
  assert.equal((await call("PUT","/policy",{...input,approverIds:[id(6)]})).status,400);
});

test("terminal decision retries cleanup by request pin before attach",async()=>{
  const {request,repo,adapter,events}=fixture();
  request.targetSha="c".repeat(40);
  const retry={...decision,decision:"reject" as const};
  const pins:any[]=[];
  adapter.close=async pin=>{
    pins.push(pin);
    if(pins.length===1) throw Error("offline");
  };
  assert.equal((await repo.appChangeRequest(retry)).prCleanupPending,true);
  assert.equal((await repo.appChangeRequest(retry)).prCleanupPending,undefined);
  assert.deepEqual(events,["decide","decide"]);
  assert.equal(pins.length,2);
  assert.equal(pins[0].requestId,requestId);
  assert.equal(pins[0].prNumber,null);
  assert.deepEqual(pins[0],pins[1]);
});

for (const stage of ["prepare","attach"]) test("cancellation during "+stage+" reconciles the late PR",async()=>{
  const {request,repo,adapter,events}=fixture();
  const prepare=adapter.prepare;
  adapter.prepare=async pin=>{
    request.state="cancelled";
    if(stage==="prepare") throw Error("lost reply");
    return prepare(pin);
  };
  adapter.close=async pin=>{
    assert.equal(pin.requestId,requestId);
    events.push("close");
    if(stage==="attach") throw Error("offline");
  };
  const result=await repo.appChangeRequest(command);
  assert.equal(result.state,"cancelled");
  assert.equal(result.prCleanupPending,stage==="attach" ? true : undefined);
  assert.deepEqual(events.slice(-2),["detail","close"]);
});

test("unknown or live attach outcome never authorizes cleanup",async()=>{
  for(const state of ["pending","ready","running","incomplete","cancelled"]){
    const {request,repo,adapter,events}=fixture();
    adapter.prepare=async()=>{
      request.state=state;
      if(state==="cancelled")request.id=id(9);
      throw Error("unknown outcome");
    };
    await assert.rejects(repo.appChangeRequest(command));
    assert.equal(events.at(-1),"detail");
    assert.ok(!events.includes("close"));
  }
});
