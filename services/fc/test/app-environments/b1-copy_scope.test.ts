import test from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../../src/lib/business-api.js";
import { makeGitCopyForge } from "../../src/lib/forge/index.js";
import { giteaOrgName, appRepoName } from "../../src/lib/forge/gitea/client.js";
import { runAppCopyTick, type CopyRunnerDeps } from "../../src/lib/app-copy/runner.js";
import type { CopyJob } from "../../src/lib/app-copy/contract.js";
import { CopyStore } from "../../src/lib/app-copy/store.js";
import { AppCopyService } from "../../src/lib/app-copy/service.js";
import { makeTeamCluAppsRepo } from "../../src/lib/teamclu-apps/repo.js";
import { noTeamCluForge } from "../../src/lib/teamclu-apps/forge.js";

const app = "00000000-0000-0000-0000-000000000001";
const team = "00000000-0000-0000-0000-000000000002";
const env = "00000000-0000-0000-0000-000000000003";
function start(extra: object, query = "") {
  return handleBusinessApiRequest({
    httpMethod: "POST", path: `/v1/apps/${app}/copies`, rawQueryString: query,
    headers: { Authorization: "Bearer user", "Content-Type": "application/json", "Idempotency-Key": "once" },
    body: JSON.stringify({ targetTeamId: team, name: "Team copy", sharedContentConfirmed: true, ...extra }),
  }, { createRepository: () => ({startAppCopy: (_: string, input: object) => input}), appCopyAvailable: () => true });
}

test("Copy forwards one selected source, never client-supplied pins", async () => {
  const result = await start({ appEnvironmentId: env, sha: "spoof" });
  assert.equal(result.statusCode, 202);
  assert.equal(JSON.parse(result.body).appEnvironmentId, env);
  assert.equal(JSON.parse(result.body).sha, undefined);
  assert.equal((await start({ appEnvironmentId: env }, "appEnvironmentId="+env)).statusCode, 400);
  assert.equal((await start({ environmentId: env })).statusCode, 400);
  assert.equal((await start({ appEnvironmentId: "bad" })).statusCode, 400);
});


const sha = "a".repeat(40);
const tree = "b".repeat(40);
const source = {appId: app, orgId: team, slug: "demo", infraProfile: null, databaseExpected: false,
  gitAuthKind: "gitea_deploy_key", gitRemoteUrl: `git@other-host:${giteaOrgName(team)}/${appRepoName(app)}.git`, branch: "feature"};

test("managed reader selects the bound branch even if main is default", async () => {
  const forge = makeGitCopyForge({url: "https://forge.invalid",owner:"legacy",token:"fixture"}, {
    sourceReadToken:"fixture-reader", fetch: async url => Response.json(String(url).includes("/branches/")
      ? {commit:{id:String(url).endsWith("/feature") ? sha : tree}}
      : {id: 1,name:appRepoName(app),private:true,default_branch:"main",permissions:{pull:true,push:false,admin:false}}),
  });
  assert.equal((await forge.pinSource(source)).commitSha,sha);
});

test("worker respects admission SHA after HEAD advances and rejects schema drift before writes", async () => {
  let job = {id:"job",sourceAppId:app,sourceType:"data_app",stage:"queued",status:"running",leaseToken:"token",
    leaseUntil:new Date(Date.now()+60_000).toISOString(),resources:{},
    sourcePin:{...source,appEnvironmentId:env,sha,tree,schemaRef:"f".repeat(64)}} as unknown as CopyJob;
  let observed = "";
  const deps: CopyRunnerDeps = {
    store:{
      async claim(){return job}, async get(){return job}, async authorize(){return true}, async source(){return source},
      async checkpoint(_id,_lease,stage,data){return job={...job,stage,resources:{...job.resources,...data}}},
      async fail(_id,_lease,errorCode){return job={...job,errorCode}},
      async retry(){return job}, async publish(){throw Error()},async markCleaned(){throw Error()},async snapshot(){return null},
    },
    git:{sourceOwner:()=>"org",targetOwner:()=>"target",async pinSource(){return {defaultBranch:"feature",commitSha:tree}},
      async inspectSource(_,commit){observed=commit;return {treeId:tree,migrations:[]}},
      async transfer(){throw Error()},async verifyTarget(){throw Error()},async cleanup(){throw Error()}},
    adminUrl:()=>"postgres://admin-a/postgres",databaseEnv:()=>({}),targetProfile:()=>null,
    db:{async captureSchemaSnapshot(){return {objects:[],migrations:[]}},async restoreSchemaSnapshot(){throw Error()},
      async verifySchemaSnapshot(){throw Error()},async cleanupSchemaSnapshot(){throw Error()}},
  };
  await runAppCopyTick(deps,Date.now()+60_000);
  assert.equal(observed,sha);
  assert.equal(job.errorCode,"app_copy_schema_changed");
  assert.equal(job.stage,"snapshot_pinned");
});


test("admission captures provider identity, serving revision and selected resource, keeping configuration private", async () => {
  const scope = {...source, appEnvironmentId:env, bindingRevision:"9007199254740993", servingSha:tree,
    sourceType:"static_web", functionNamingMode:"environment_code", variables:{COLOR:"green"}};
  let accesses = 0;
  let stored: unknown;
  const store = new CopyStore({
    from(){throw Error()},
    async rpc(method,args){
      if(method==="read_app_environment_resources") {
        assert.equal(args.p_environment,env);
        return {error:null,data:{environmentId:env,generation:"1",code:"e-k7m2q9vx4n8p",currentDeploymentId:null,bindings:[],
          app:{id:app,org_id:team,slug:"demo",app_code:"a-k7m2q9vx4n8p",function_naming_mode:"environment_code",
            infra_profile:null,fc_function_name:null,fc_region:null,oss_bucket:null}}};
      }
      assert.equal(method,"app_copy_scope");
      if(args.p_pin) stored = {id:"job",source_pin:args.p_pin,status:"queued",stage:"queued"};
      return {error:null,data:stored ? {job:stored} : {source:scope}};
    },
  },{ALIYUN_ACCOUNT_ID:"123",APPS_REGION:"cn-hangzhou",APPS_OSS_BUCKET:"archive"},{
    async pinSource(){accesses++;return {commitSha:sha,defaultBranch:"feature",repositoryId:"17"}},
    async inspectSource(src){assert.equal(src.repositoryId,"17");return {treeId:tree,migrations:[]}},
    sourceOwner:()=>"org",targetOwner:()=>"target",async transfer(){throw Error()},async verifyTarget(){throw Error()},async cleanup(){throw Error()},
  });
  const input={sourceAppId:app,appEnvironmentId:env,userId:"user",targetTeamId:team,idempotencyKey:"key",name:"Copy",sharedContentConfirmed:true};
  const service=new AppCopyService(store);
  const first=await service.start(input);
  assert.deepEqual(first.source,{appEnvironmentId:env,branch:"feature",sha,tree,servingSha:tree});
  assert.deepEqual(await service.start(input),first);
  assert.equal(accesses,1);
});


test("explicit Copy checks the source and caller in SQL without falling back to implicit enqueue", async () => {
  const calls: string[] = [];
  const serviceRoleClient = async () => ({ async rpc(name: string, args: any) {
    calls.push(name);
    assert.equal(args.p_user, "user");
    assert.equal(args.p_app, app);
    assert.equal(args.p_environment, env);
    assert.equal(args.p_team, team);
    assert.equal(args.p_pin, null);
    return {error:{code:"PT404", message:"app_copy_source_not_found"}};
  } });
  const repo = makeTeamCluAppsRepo({supabase:{},serviceRoleClient,
    getCurrentUser:async()=>({data:{user:{id:"user"}}}),forge:noTeamCluForge()({serviceRoleClient})});
  await assert.rejects(repo.startAppCopy(app,{appEnvironmentId:env,targetTeamId:team,idempotencyKey:"once",
    name:"Copy",sharedContentConfirmed:true}),{statusCode:404,code:"app_copy_source_not_found"});
  assert.deepEqual(calls, ["app_copy_scope"]);
});
