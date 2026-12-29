import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { environmentBranches } from "../../src/lib/forge/environment-branches.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";

const appId = "10000000-0000-4000-8000-000000000001";
const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
const target = { appId, appEnvironmentId };
const branch = "team/main", commitSha = "a".repeat(40), treeSha = "b".repeat(40);
const bindingRevision = "9007199254740993";
const config = { GITEA_URL:"https://forge.test", GITEA_TOKEN:"fixture", GITEA_OWNER:"owner" };
const getCurrentUser = async () => ({ data: { user: { id: "verified" } } });
process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;

test("discovery rejects remote overrides and duplicate cursors, rebind requires an exact decimal revision", async () => {
  const api = new Hono();
  const calls = [];
  const repository = {
    async listEnvironmentBranches(...args) { calls.push(args); return {items:[], nextCursor:null}; },
    async manageAppEnvironment(args) { calls.push(args); return {}; },
  };
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const call = (path:string, body?:object) => api.request("/v1/apps/"+appId+"/"+path, {
    method: body ? "PATCH":"GET", headers: {authorization:"Bearer fixture","content-type":"application/json"},
    body:JSON.stringify(body),
  });
  assert.equal((await call("environment-branches?cursor=2")).status,200);
  assert.deepEqual(calls[0],[appId,"2"]);
  for (const q of ["remoteUrl=x","appEnvironmentId=x","cursor=1&cursor=1","cursor=0","cursor=2.2","cursor=99999999999"])
    assert.equal((await call("environment-branches?"+q)).status,400,q);
  const path = "environments/"+appEnvironmentId;
  for (const expectedBindingRevision of [undefined,0,"-1","01","9223372036854775808"])
    assert.equal((await call(path,{branch,expectedBindingRevision})).status,400);
  assert.equal((await call(path,{branch,expectedBindingRevision:bindingRevision})).status,200);
  assert.deepEqual(calls[1],{appId,operation:"patch",input:{appEnvironmentId,branch,expectedBindingRevision:bindingRevision}});
});

for (const hosted of [true,false]) {
  const provider = hosted ? "gitea" : "github";
  const fullName = hosted ? "owner/tc-app-"+appId : "example/demo";
  const remoteUrl = hosted ? "git@forge.test:"+fullName+".git" : "https://github.com/"+fullName+".git";
  const authKind = hosted ? "gitea_deploy_key" : "https_token";
  const root = (hosted ? "https://forge.test/api/v1" : "https://api.github.com")+"/repos/"+fullName;
  const app = {id:appId,git_remote_url:remoteUrl,git_auth_kind:authKind};
  const ref = (name:string) => ({name,commit:hosted ? {id:commitSha} : {sha:commitSha}});
  function repo(request:typeof fetch, rpc:Function) {
    return makeEnvironmentManagementRepo({getCurrentUser,serviceRoleClient:async()=>({rpc}),
      forge:{environmentBranches:async row => environmentBranches(row,"fixture",config,request)}});
  }
  test(provider+" exact slashed ref, immutable repo and tree, same SHA on another ref stays distinct", async () => {
    let name = branch, id = 31, stale = false, remote = remoteUrl;
    let reads = 0, forged = false, wrongTree = false;
    const r = repo(async url => {
      reads++;
      if (url === root) return Response.json({full_name:fullName,id:forged ? id++ : id});
      if (url === root+"/branches/"+encodeURIComponent(name)) return Response.json(ref(name));
      if (url === root+"/git/commits/"+commitSha) {
        const tree = {sha:treeSha};
        return Response.json({sha:wrongTree ? treeSha : commitSha,...(hosted ? {commit:{tree}} : {tree})});
      }
      throw Error("unexpected forge path");
    }, async (_,args) => {
      assert.equal(args.p_caller_user_id,"verified");
      if (!remote) return {error:{code:"PT404"}};
      return {data:{...target,branch:name,bindingRevision,remote:{remoteUrl:stale && reads ? "changed":remote,authKind}}};
    });
    const pin = { ...target, repositoryId:hosted ? "gitea:forge.test:31":"github:31", branch,bindingRevision,commitSha,treeSha };
    assert.deepEqual(await r.resolveBuildSource({...target,remoteUrl:"ignored"} as typeof target),pin);
    name = "other";
    assert.deepEqual(await r.resolveBuildSource(target),{...pin,branch:name});
    id = 32;
    assert.notEqual((await r.resolveBuildSource(target)).repositoryId,pin.repositoryId);
    wrongTree = true;
    await assert.rejects(r.resolveBuildSource(target),{statusCode:503});
    wrongTree = false;
    forged = true;
    await assert.rejects(r.resolveBuildSource(target),{statusCode:409});
    forged = false;
    stale = true;
    reads = 0;
    await assert.rejects(r.resolveBuildSource(target),{statusCode:409});
    remote = "";
    reads = 0;
    await assert.rejects(r.resolveBuildSource(target),{statusCode:404});
    assert.equal(reads,0);
  });

  test(provider+" readable repository with denied branch maps to forbidden, missing branch stays null", async () => {
    let status = 403;
    const git = environmentBranches(app,"fixture",config,async url => {
      if (url === root) return Response.json({full_name:fullName,id:31});
      assert.equal(url, root+"/branches/team%2Fmain");
      return new Response(null,{status});
    });
    assert.equal(await git.repositoryId(),hosted ? "gitea:forge.test:31":"github:31");
    for (status of [403,401]) await assert.rejects(git.head(branch),{statusCode:403,code:"forbidden"});
    status = 404;
    assert.equal(await git.head(branch),null);
    status = 500;
    await assert.rejects(git.head(branch),{statusCode:503});
  });

  test(provider+" paginates without following untrusted provider URLs and refuses missing credentials",async () => {
    let called = "";
    const git = environmentBranches(app,"fixture",config,async url => {
      called = String(url);
      return Response.json([ref(branch),ref("other")],{headers:{link:'<https://elsewhere.test/>; rel="next"'}});
    });
    assert.deepEqual(await git.list("2"),{items:[{name:branch,sha:commitSha},{name:"other",sha:commitSha}],nextCursor:"3"});
    assert.equal(called,root+"/branches?page=2&"+(hosted?"limit":"per_page")+"=30");
    await assert.rejects(async () => environmentBranches(app,undefined,{},async()=>Response.json([])).list(),{statusCode:503});
    await assert.rejects(repo(async()=>{throw Error("must not call Git")},async()=>({error:{code:"PT409"}}))
      .listEnvironmentBranches(appId),{statusCode:409});
  });

  test(provider+" existing branch conflicts and timed-out creation reads back without reposting",async () => {
    let exists = true, state = "pending", posts = 0;
    const r = repo(async (url,options) => {
      if (options.method==="POST") {
        posts++;
        assert.deepEqual(JSON.parse(String(options.body)),hosted ? {new_branch_name:branch,old_ref_name:commitSha}
          : {ref:"refs/heads/team/main",sha:commitSha});
        exists = true;
        throw Error("timeout");
      }
      return exists ? Response.json(ref(branch)) : new Response(null,{status:404});
    },async (_,args) => {
      if (args.p_operation==="reserve") return {data:{state,appEnvironmentId,idempotencyKey:args.p_input.idempotencyKey,remote:{remoteUrl,authKind}}};
      if (args.p_operation==="claim") { state = "sending"; return {data:{claimed:true}}; }
      return {data:{lifecycle:args.p_operation==="finish" ? "active":"failed"}};
    });
    const create = (idempotencyKey:string) => r.manageAppEnvironment({appId,operation:"reserve",input:{branch,name:"Test",idempotencyKey,createFromSha:commitSha}});
    await assert.rejects(create("duplicate"),{code:"branch_exists"});
    exists = false;
    await assert.rejects(create("retry"),{statusCode:503});
    assert.deepEqual(await create("retry"),{lifecycle:"active"});
    assert.equal(posts,1);
  });
}

test("rebind uses the versioned gate before and after Git and blocks repository replacement", async () => {
  let swapped = false, reads = 0;
  const calls = [];
  const input = {appEnvironmentId, branch, expectedBindingRevision:bindingRevision};
  const repo = makeEnvironmentManagementRepo({getCurrentUser,
    serviceRoleClient:async()=>({rpc:async (name,args)=>{
      calls.push([name,args.p_operation,args.p_input.expectedBindingRevision]);
      return {data:{remote:{remoteUrl:"https://github.com/example/demo"},revision:bindingRevision}};
    }}),
    forge:{environmentBranches:async()=>({
      repositoryId:async()=>swapped ? "github:"+ ++reads : "github:1",
      head:async()=>commitSha, create:async()=>{throw Error("unexpected create");},
    })},
  });
  const patch = () => repo.manageAppEnvironment({appId,operation:"patch",input});
  await patch();
  assert.deepEqual(calls,[["manage_app_environment_branch","inspect",bindingRevision],
    ["manage_app_environment_branch","patch",bindingRevision]]);
  swapped = true;
  await assert.rejects(patch(),{statusCode:409});
  assert.equal(calls.length,3);
});
