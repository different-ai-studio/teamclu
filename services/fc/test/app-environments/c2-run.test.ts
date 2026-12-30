import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {executePromotion} from "../../src/lib/app-environments/request-apply.js";
import {canonical} from "../../src/lib/app-environments/artifact-proof.js";
import {environmentOperations} from "../../src/lib/app-environments/operations.js";
const hash=(v:unknown)=>"sha256:"+createHash("sha256").update(canonical(v)).digest("hex");
function fixture(){
  const appId=randomUUID(),appEnvironmentId=randomUUID(),sourceEnvironmentId=randomUUID();
  const requestId=randomUUID(),executionId=randomUUID(),original=randomUUID(),human=randomUUID();
  const scope={appId,appEnvironmentId,requestId,executionId,userId:randomUUID(),agentId:randomUUID(),
    deviceId:"device",hostGenerationId:"host",sessionId:randomUUID()};
  const source={appId,appEnvironmentId:sourceEnvironmentId,branch:"test",bindingRevision:"1",
    commitSha:"a".repeat(40),treeSha:"b".repeat(40),repositoryId:"gitea:example.test:7"};
  const declaration={build:{kind:"node"},start:{args:[],command:["./run"],fcRuntime:"custom.debian10",layers:[],port:8080}};
  const artifact={kind:"zip",digest:hash("app"),locator:"oss://stage/app-releases/"+appId+"/"+original+"/"+"d".repeat(64)+"/code.zip",
    versionId:"pinned",crc64:"42",size:32};
  const digests={migrationDigest:hash([]),declarationDigest:hash(declaration),buildInputDigest:hash("build")};
  const pin={requestId,sourceBranch:"test",targetBranch:"main",repositoryId:source.repositoryId,sourceSha:source.commitSha,
    expectedTreeSha:source.treeSha,targetSha:"c".repeat(40),prNumber:1};
  const request={id:requestId,appId,appEnvironmentId,releaseId:randomUUID(),kind:"promotion",state:"running",sourceEnvironmentId,
    targetSha:pin.targetSha,forgeProof:{...pin,state:"open",mergeSha:null},digest:"a".repeat(64),
    snapshot:{...digests,artifactDigest:artifact.digest,sourceEnvironmentId,sourceBranch:"test",sourceBindingRevision:"1",
      targetBranch:"main",repositoryId:pin.repositoryId,commitSha:pin.sourceSha,treeSha:pin.expectedTreeSha,configRef:null}};
  const projection={id:appId,type:"static_web",app_code:"a-k7m2q9vx4n8p",fc_function_name:"a-k7m2q9vx4n8p",
    slug:"demo",function_naming_mode:"app_code",infra_profile:null,environment_code:"e-k7m2q9vx4n8p"};
  const row={request,manifest:{source,artifact,configKeys:[],...digests},declaration,migrations:[] as unknown[],
    userId:human,projection,remote:{remoteUrl:"synthetic",authKind:"gitea_deploy_key"}};
  const calls:string[]=[];
  const fail={at:""};
  function step(name:string){calls.push(name);if(fail.at===name)throw Error("simulated");}
  const db={async rpc(name:string,args:any){
    if(name==="promotion_dispatch"){
      assert.deepEqual(args.p_execution,scope);
      step(args.p_rpc);
      return {data:true};
    }
    const p=args.p_payload;
    assert.equal(p.userId,scope.userId);
    assert.equal(p.executionId,executionId);
    if(name==="prepare_promotion"){
      step("prepare");
      return {data:{projection,configRef:null,fence:{appId,environmentId:appEnvironmentId,token:p.token,operationId:randomUUID(),
        attemptId:executionId,generation:"2"}}};
    }
    assert.equal(name,"app_promotion_execution");
    step(args.p_action);
    if(args.p_action==="before_merge")return {data:{allowed:true}};
    if(args.p_action==="claim")return {data:row};
    if(args.p_action==="released")assert.equal(p.attemptId,executionId);
    return {data:{id:requestId,state:args.p_action}};
  }};
  const forge=()=>({review:async()=>request.forgeProof,merge:async(_:unknown,check:()=>Promise<void>)=>{await check();step("merge");return {...pin,state:"merged",mergeSha:"e".repeat(40)};}});
  const platform=()=>({platform:{objectStore:{releaseArchives:{bucket:"stage",region:"cn-hangzhou",resolve:async(input:any)=>{
    step("archive");assert.equal(input.attemptId,original);return artifact;
  }}}}});
  const run=()=>executePromotion(db,scope,async input=>{
    step("apply");
    assert.equal(input.release.manifest.source.appEnvironmentId,sourceEnvironmentId);
    assert.equal(input.fence.environmentId,appEnvironmentId);
    assert.equal(input.release.archiveEvidence?.versionId,"pinned");
    assert.deepEqual(input.migrations,[]);
  },forge as any,platform as any);
  return {run,row,calls,fail};
}
test("a promotion needs the approved archive, merge receipt, target switch and verified deployment",async t=>{
  for(const [key,value] of Object.entries({ALIYUN_ACCOUNT_ID:"123",APPS_REGION:"cn-hangzhou"})){
    const old=process.env[key];t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
    process.env[key]=value;
  }
  const f=fixture();
  const result=await f.run();
  assert.deepEqual(f.calls,["claim","archive","before_merge","merge","merged","prepare","assert_environment_fence","apply","released"]);
  assert.equal(result.state,"released");
  for(const stage of ["archive","before_merge","merge","merged","prepare","apply","released"]){
    const c=fixture();c.fail.at=stage;
    assert.equal((await c.run()).state,["archive","before_merge"].includes(stage)?"review":"hold");
    assert.equal(c.calls.filter(v=>v===stage).length,1);
    if(["archive","before_merge","merge","merged","prepare"].includes(stage))assert.ok(!c.calls.includes("apply"));
  }
  const scaling=fixture();
  Object.assign(scaling.row.request.snapshot,{targetDeploymentId:randomUUID()});
  Object.assign(scaling.row.projection,{start_spec:{alwaysOn:true}});
  assert.equal((await scaling.run()).state,"review");
  assert.deepEqual(scaling.calls,["claim","review"]);
  const drift=fixture();drift.row.migrations.push({name:"0001_change.sql",sql:"select 1"});
  assert.equal((await drift.run()).state,"review");
  assert.deepEqual(drift.calls,["claim","review"]);
});
test("only explicit deployment reads may use the narrower Write projection",async()=>{
  const calls:string[]=[];
  const ops=environmentOperations({rpc:async(_,args)=>{
    calls.push(String(args.p_action));
    return args.p_action==="deployRead"?{data:{revision:"1",projection:{environment_code:"test"}},error:null}
      :{data:null,error:{code:"PT403"}};
  }},"user",{mode:"active",appId:randomUUID(),environmentId:randomUUID()});
  await assert.rejects(ops.read({}));
  await ops.read({},false,true);
  assert.deepEqual(calls,["read","read","deployRead"]);
});
