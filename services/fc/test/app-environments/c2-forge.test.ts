import assert from "node:assert/strict";
import { test } from "node:test";
import { createPromotionForge } from "../../src/lib/forge/promotion.js";

const env = { GITEA_URL:"https://forge.test", GITEA_TOKEN:"fixture", GITEA_OWNER:"owner" };
const id = "10000000-0000-4000-8000-000000000001";
const repo = { id:7, full_name:"owner/tc-app-" + id };
const app = { id, git_auth_kind:"gitea_deploy_key", git_remote_url:"git@forge.test:" + repo.full_name + ".git" };
const pin = { requestId:id, repositoryId:"gitea:forge.test:7", sourceBranch:"test", targetBranch:"main",
  sourceSha:"a".repeat(40), targetSha:"b".repeat(40), expectedTreeSha:"c".repeat(40) };
const merged = "d".repeat(40), other = "e".repeat(40);

function fixture(list?: (page:number,pull:any)=>Response) {
  const state = {
    requests: [] as string[], writes: [] as string[], branch:null as string|null, target:pin.targetSha,
    pull:null as any, timeout:false, badTree:false, badParent:false, ci:"success", count:1, protected:true, canMerge:true,
    rejectMerge:false, denied:false, missing:false, contained:false, mergeTimeout:false,
  };
  const request:typeof fetch = async (url, init) => {
    const path = String(url).slice((env.GITEA_URL + "/api/v1").length);
    const route = path.replace("/repos/" + repo.full_name, "");
    assert.equal(init.redirect, "error");
    state.requests.push(route);
    const json = Response.json;
    const body = init.body && JSON.parse(String(init.body));
    if (body) state.writes.push(route);
    if (route === "/user") return json({id:42});
    if (route === "") return json(repo);
    if (route.startsWith("/git/commits/")) {
      const sha = route.split("/").pop();
      if (state.denied || state.missing) return new Response(null,{status:state.denied ? 403 : 404});
      const parents = sha === merged ? [state.badParent ? other : pin.targetSha, pin.sourceSha]
        : state.contained ? (sha === pin.targetSha ? [pin.sourceSha] : [])
        : sha === pin.sourceSha ? [pin.targetSha] : [];
      return json({sha,parents:parents.map(sha=>({sha})),commit:{tree:{sha:sha===merged && state.badTree ? other : pin.expectedTreeSha}}});
    }
    if (route === "/branches") {
      assert.equal(body.old_ref_name,pin.sourceSha);
      state.branch = body.new_branch_name;
      return json({}, {status:201});
    }
    if (route.startsWith("/branches/")) {
      const name = decodeURIComponent(route.slice(10));
      const sha = name === "main" ? state.target : name === "test" ? other : name === state.branch ? pin.sourceSha : null;
      return sha ? json({name,commit:{id:sha},protected:state.protected,user_can_merge:state.canMerge}) : new Response(null,{status:404});
    }
    if (route.startsWith("/pulls?") && list) return list(Number(new URL(String(url)).searchParams.get("page")),state.pull);
    if (route.startsWith("/pulls?")) return json(state.pull && route.endsWith("page=1") ? [state.pull] : []);
    if (route === "/pulls") {
      assert.equal(body.head,state.branch);
      state.pull = { ...body,number:8,user:{id:42},head:{ref:body.head,sha:pin.sourceSha,repo},
        base:{ref:body.base,sha:pin.targetSha,repo},state:"open",merged:false,mergeable:true,draft:false };
      if (state.timeout) throw Error("timeout");
      return json(state.pull, {status:201});
    }
    if (route === "/pulls/8") {
      if (body) state.pull.state = body.state;
      return json(state.pull);
    }
    if (route === "/commits/"+pin.sourceSha+"/status") return json({sha:pin.sourceSha,state:state.ci,total_count:state.count});
    if (route === "/pulls/8/merge") {
      assert.equal(body.head_commit_id,pin.sourceSha);
      assert.equal(body.Do,"merge");
      assert.equal(body.force_merge,false);
      assert.equal(body.merge_when_checks_succeed,false);
      if (state.rejectMerge) return new Response(null,{status:405});
      state.target = merged;
      Object.assign(state.pull,{merged:true,state:"closed",merge_commit_sha:merged});
      if (state.mergeTimeout) throw Error("timeout");
      return new Response(null,{status:200});
    }
    throw Error("unexpected " + route);
  };
  return {state, forge:createPromotionForge(app,env,request)};
}

test("snapshot PR and merge reconcile lost replies without using newer source or repeating writes",async()=>{
  const {state,forge} = fixture();
  state.timeout = state.mergeTimeout = true;
  const receipt = await forge.prepare(pin);
  assert.equal(receipt.prNumber,8);
  assert.deepEqual(await forge.prepare(pin),receipt);
  assert.equal((await forge.review(receipt)).state,"open");
  assert.equal((await forge.merge(receipt)).mergeSha,merged);
  assert.equal((await forge.merge(receipt)).state,"merged");
  await forge.close(receipt);
  assert.deepEqual(state.writes,["/branches","/pulls","/pulls/8/merge"]);
  assert.ok(!state.requests.includes("/branches/test"));
});

test("same or already contained snapshot needs no PR, unrelated same branch cannot create one",async()=>{
  const {state,forge} = fixture();
  await assert.rejects(forge.prepare({...pin,sourceBranch:"main"}));
  state.contained = true;
  for (const sourceBranch of ["main","test"]) {
    const receipt = await forge.prepare({...pin,sourceBranch});
    assert.equal(receipt.state,"contained");
    assert.equal((await forge.merge(receipt)).prNumber,null);
  }
  assert.deepEqual(state.writes,[]);
});

test("foreign, inaccessible or incomplete snapshots fail before writes",async()=>{
  assert.throws(()=>createPromotionForge({...app,git_auth_kind:null},env));
  const {state,forge} = fixture();
  await assert.rejects(forge.prepare({...pin,repositoryId:"gitea:forge.test:9"}));
  await assert.rejects(forge.prepare({...pin,expectedTreeSha:other}));
  state.denied = true;
  await assert.rejects(forge.prepare(pin));
  state.denied = false;
  state.missing = true;
  await assert.rejects(forge.prepare(pin));
  assert.deepEqual(state.writes,[]);
});

test("no merge without persisted binding, matching refs, CI, merge permission and conflict checks",async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  await assert.rejects(forge.merge(pin));
  state.target = other;
  await assert.rejects(forge.merge(receipt));
  state.target = pin.targetSha;
  state.canMerge = false;
  await assert.rejects(forge.merge(receipt));
  state.canMerge = true;
  state.ci = "pending";
  await assert.rejects(forge.merge(receipt));
  state.ci = "success";
  state.pull.mergeable = false;
  await assert.rejects(forge.merge(receipt));
  state.pull.mergeable = true;
  state.pull.head.sha = other;
  await assert.rejects(forge.review(receipt));
  assert.deepEqual(state.writes,["/branches","/pulls"]);
});

for (const key of ["badTree","badParent"] as const) test("merge evidence rejects "+key,async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  state[key] = true;
  await assert.rejects(forge.merge(receipt));
  await assert.rejects(forge.merge(receipt));
  assert.equal(state.writes.filter(path=>path.endsWith("/merge")).length,1);
});

test("only platform-owned open PRs may be closed",async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  state.pull.user.id = 23;
  await assert.rejects(forge.close(receipt));
  state.pull.user.id = 42;
  await forge.close(receipt);
  await forge.close(receipt);
  assert.equal(state.pull.state,"closed");
  assert.deepEqual(state.writes,["/branches","/pulls","/pulls/8"]);
});

test("protected target still requires explicit merge permission",async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  state.canMerge = false;
  await assert.rejects(forge.merge(receipt));
  assert.deepEqual(state.writes,["/branches","/pulls"]);
});

test("merged receipt cannot bypass CI or policy recheck",async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  await forge.merge(receipt);
  state.ci = "failure";
  await assert.rejects(forge.review(receipt));
  state.ci = "success";
  state.canMerge = false;
  await assert.rejects(forge.merge(receipt));
});

test("human review does not merge or bypass a pending repository check",async()=>{
  const {state,forge} = fixture();
  const receipt = await forge.prepare(pin);
  state.ci = "pending";
  assert.equal((await forge.review(receipt!))?.state,"open");
  await assert.rejects(forge.merge(receipt!));
  assert.deepEqual(state.writes,["/branches","/pulls"]);
});

test("long history reconciles lost creates and closes only the pinned PR beyond page 20",async()=>{
  const history=Array.from({length:615},(_,i)=>({number:i+10,title:"other",head:{ref:"other"}}));
  const {state,forge}=fixture((page,pull)=>{
    const rows=pull ? [...history,pull] : history;
    return Response.json(rows.slice((page-1)*30,page*30),{headers:{"X-Total-Count":String(rows.length)}});
  });
  state.timeout=true;
  const receipt=await forge.prepare(pin);
  assert.deepEqual(await forge.prepare(pin),receipt);
  state.pull.user.id=23;
  await assert.rejects(forge.close(pin));
  state.pull.user.id=42;
  await forge.close(pin);
  assert.deepEqual(state.writes,["/branches","/pulls","/pulls/8"]);
});

test("missing or repeated pages never establish PR absence",async()=>{
  for(const repeat of [true,false]){
    const {state,forge}=fixture(page=>Response.json(page===1 || (page===2 && repeat)
      ? [{number:9,title:"other",head:{ref:"other"}}] : [],{headers:{"X-Total-Count":"2"}}));
    await assert.rejects(forge.prepare(pin));
    assert.deepEqual(state.writes,[]);
  }
});

test("contradictory pagination metadata and malformed entries fail before creation",async()=>{
  for(const list of [
    ()=>Response.json([],{headers:{Link:'</pulls?page=2>; rel="next"'}}),
    (page:number)=>Response.json(page===1 ? [{number:9}] : []),
  ]){
    const {state,forge}=fixture(list);
    await assert.rejects(forge.prepare(pin));
    assert.deepEqual(state.writes,[]);
  }
});

test("fresh managed Gitea repository allows an explicitly empty status list without branch protection",async()=>{
  const {state,forge}=fixture();
  const receipt=await forge.prepare(pin);
  state.protected=false;
  state.count=0;
  state.ci="pending";
  assert.equal((await forge.merge(receipt)).mergeSha,merged);
  assert.deepEqual(state.writes,["/branches","/pulls","/pulls/8/merge"]);
});

test("unprotected branches still require permission, valid statuses and matching refs",async()=>{
  const {state,forge}=fixture();
  const receipt=await forge.prepare(pin);
  state.protected=false;
  for (const [ci,count] of [["pending",1],["failure",1],["error",0],["success",0],
    ["pending",null],["pending","0"],["pending",-1],["pending",undefined]] as const) {
    Object.assign(state,{ci,count});
    await assert.rejects(forge.merge(receipt));
  }
  state.count=0;
  state.ci="pending";
  state.canMerge=false;
  await assert.rejects(forge.merge(receipt));
  state.canMerge=true;
  Object.assign(state,{protected:null});
  await assert.rejects(forge.merge(receipt));
  assert.deepEqual(state.writes,["/branches","/pulls"]);
});

test("empty status history never overrides Gitea's branch rules",async()=>{
  const {state,forge}=fixture();
  const receipt=await forge.prepare(pin);
  state.ci="pending";
  state.count=0;
  state.rejectMerge=true;
  await assert.rejects(forge.merge(receipt));
  assert.equal(state.pull.merged,false);
  assert.equal(state.target,pin.targetSha);
  assert.deepEqual(state.writes,["/branches","/pulls","/pulls/8/merge"]);
});
