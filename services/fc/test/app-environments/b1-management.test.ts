import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";

const appId = "10000000-0000-4000-8000-000000000001";
const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
const create = { name: "测试", branch: "team/main", idempotencyKey: "test" };

test("management requires path-only targets and explicit branch selection", async () => {
  const api = new Hono();
  const calls: unknown[] = [];
  const repository = { async manageAppEnvironment(input: unknown) { calls.push(input); return {}; } };
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  const call = (method: string, path: string, input?: unknown) => api.request(
    `/v1/apps/${appId}/${path}`, { method, headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify(input) });
  assert.equal((await call("GET", "environments")).status, 200);
  assert.equal((await call("POST", "environments", create)).status, 200);
  assert.equal((await call("PATCH", "environments/" + appEnvironmentId, { name: "测试" })).status, 200);
  assert.equal((await call("PATCH", "environment-defaults", { defaultEnvironmentId: appEnvironmentId })).status, 200);
  for (const bad of [{appEnvironmentId}, {branch: "a..b"}, {branch: "a/.git"}, {branch: ""}, {createFromSha: "HEAD"}, {name: " "}]) {
    assert.equal((await call("POST", "environments", {...create,...bad})).status, 400);
  }
  assert.equal((await call("PATCH", "environments/" + appEnvironmentId + "?appEnvironmentId=" + appEnvironmentId, {branch:"main"})).status,400);
  const long = Array.from({length: 1200}, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
  for (const value of [long.slice(0,86), long]) {
    for (const field of ["name", "idempotencyKey"]) {
      assert.equal((await call("POST", "environments", {...create,[field]:value})).status,400);
    }
    assert.equal((await call("PATCH", "environments/" + appEnvironmentId, {name:value})).status,400);
  }
  assert.equal(calls.length, 4);
  assert.equal((await call("POST", "environments", {...create,name:long.slice(0,85)})).status,200);
  assert.deepEqual(calls[1], {appId, operation:"reserve", input:create});
});

test("remote branch operations verify exact refs and only create from the requested SHA", async () => {
  const { environmentBranches } = await import("../../src/lib/forge/environment-branches.js");
  const sha = "a".repeat(40);
  for (const hosted of [false, true]) {
    const calls: string[] = [];
    let name = "other";
    const remote = hosted ? `git@forge.test:owner/tc-app-${appId}.git` : "https://github.com/example/demo.git";
    const branches = environmentBranches({ id: appId, git_remote_url: remote,
      git_auth_kind: hosted ? "gitea_deploy_key" : "https_token" }, "fixture",
      {GITEA_URL:"https://forge.test", GITEA_TOKEN:"fixture", GITEA_OWNER:"owner"},
      async (url, opts) => {
        calls.push(String(url));
        assert.equal(opts.redirect,"error");
        if (opts.method === "POST") {
          assert.deepEqual(JSON.parse(String(opts.body)), hosted ? {new_branch_name:create.branch,old_ref_name:sha}
            : {ref:"refs/heads/team/main",sha});
          return new Response("{}", {status:201});
        }
        return Response.json({name,commit:hosted ? {id:sha} : {sha}});
      });
    await assert.rejects(branches.head(create.branch), {statusCode:503});
    name = create.branch;
    assert.equal(await branches.head(create.branch),sha);
    await branches.create(create.branch,sha);
    const root = hosted ? `https://forge.test/api/v1/repos/owner/tc-app-${appId}` : "https://api.github.com/repos/example/demo";
    assert.equal(calls[0],root+"/branches/team%2Fmain");
    assert.equal(calls[2],root+(hosted ? "/branches" : "/git/refs"));
  }
});

test("pilot gate precedes RPC, conflicts require explicit reuse and lost create replies reconcile without a second POST", async t => {
  const { makeEnvironmentManagementRepo } = await import("../../src/lib/app-environments/management.js");
  const previous = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (previous === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = previous;
  });
  delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  const sha = "b".repeat(40);
  let head: string | null = sha;
  let state = "pending";
  let posts = 0;
  let now = 0;
  let claimedAt: number | undefined;
  let readFailure = false;
  const cancelled = new Set<string>();
  const operations: string[] = [];
  const repo = makeEnvironmentManagementRepo({
    getCurrentUser: async () => ({data:{user:{id:"user"}}}),
    serviceRoleClient: async () => ({ rpc: async (_,p) => {
      operations.push(p.p_operation);
      const key = p.p_input.idempotencyKey;
      if (p.p_operation === "cancel") {
        assert.equal(p.p_input.state, "pending");
        cancelled.add(key);
        return {data:{cancelled:true}};
      }
      if (p.p_operation === "reserve") {
        if (cancelled.has(key) || (claimedAt !== undefined && now - claimedAt < 30_000)) return {error:{code:"PT409"}};
        return {data:{appEnvironmentId,state,idempotencyKey:key,remote:{remoteUrl:"https://github.com/example/demo"}}};
      }
      if (p.p_operation === "claim") { state = "sending"; claimedAt = now; return {data:{claimed:true}}; }
      return {data:{appEnvironmentId, lifecycle:"active",bindingRevision:"1"}};
    }}),
    forge:{ environmentBranches:async () => ({ head:async () => { if (readFailure) throw Error("offline"); return head; }, create:async () => {
      posts++; head = sha; throw Error("lost reply");
    }}) },
  });
  const register = (idempotencyKey = "write") => repo.manageAppEnvironment({appId,operation:"reserve",input:{...create,idempotencyKey,createFromSha:sha}});
  await assert.rejects(register(), {statusCode:404});
  assert.equal(operations.length,0);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  await assert.rejects(register("conflict"), {statusCode:409});
  assert.deepEqual(operations,["reserve","cancel"]);
  head = null;
  await assert.rejects(register(), {statusCode:503});
  await assert.rejects(register(), {statusCode:409});
  now += 30_001;
  readFailure = true;
  await assert.rejects(register(), {statusCode:503});
  assert.equal(cancelled.has("write"),false);
  readFailure = false;
  const reply = await register();
  assert.ok("appEnvironmentId" in reply);
  assert.equal(reply.appEnvironmentId,appEnvironmentId);
  assert.equal(posts,1);
});

test("first Git read failures release pending work before any write claim", async t => {
  const { makeEnvironmentManagementRepo } = await import("../../src/lib/app-environments/management.js");
  const { environmentBranches } = await import("../../src/lib/forge/environment-branches.js");
  const previous = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  t.after(() => {
    if (previous === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = previous;
  });
  for (const status of [401,403,503]) {
    const operations: string[] = [];
    const repo = makeEnvironmentManagementRepo({
      getCurrentUser: async () => ({data:{user:{id:"user"}}}),
      serviceRoleClient: async () => ({rpc: async (_,p) => {
        operations.push(p.p_operation);
        if (p.p_operation === "cancel") {
          assert.equal(p.p_input.state,"pending");
          assert.equal(p.p_input.retryable,true);
        }
        return {data:{appEnvironmentId,state:"pending",idempotencyKey:create.idempotencyKey,
          remote:{remoteUrl:"https://github.com/example/demo"}}};
      }}),
      forge:{environmentBranches:async app => environmentBranches(app,undefined,{},async () => new Response(null,{status}))},
    });
    await assert.rejects(repo.manageAppEnvironment({appId,operation:"reserve",input:create}), {statusCode:status === 503 ? 503 : 403});
    assert.deepEqual(operations,["reserve","cancel"]);
  }
});
