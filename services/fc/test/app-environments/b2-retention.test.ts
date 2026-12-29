import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";
import { sweepVersions } from "../../src/lib/app-environments/purge.js";
import * as releases from "../../src/lib/app-environments/releases.js";

const appId = randomUUID(), appEnvironmentId = randomUUID(), userId = randomUUID();
const path = `/v1/apps/${appId}/environments/${appEnvironmentId}/deployments`;
const attemptId = randomUUID(), releaseId = randomUUID();
const attempt = {
  attemptId, appEnvironmentId, generation:"9007199254740993", status:"failed", serving:false,
  createdAt:"2026-12-29T00:00:00Z", finishedAt:null, releaseId:null, branch:null,
  manifestDigest:null, gitCommitSha:null, artifactDigest:null,
};
const servingAttempt = {...attempt, attemptId: randomUUID(), releaseId, status:"succeeded", serving:true,
  branch:"main", gitCommitSha:"a".repeat(40), artifactDigest:"sha256:"+"b".repeat(64), manifestDigest:"sha256:"+"c".repeat(64)};

test("history authorizes each page, excludes private evidence and rejects conflicting selectors", async t => {
  const prior = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (prior === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = prior;
  });
  const api = new Hono();
  const calls: unknown[] = [];
  let error: {code:string} | null = null;
  const page = {name:"Test",branch:"main",bindingRevision:"2",items:[attempt],nextCursor:attemptId,servingAttempt};
  const data = {...page, locator:"private",items:[{...attempt, config:"private"}], servingAttempt:{...servingAttempt,token:"private"}};
  const repository = makeEnvironmentManagementRepo({
    getCurrentUser: async () => ({data:{ user:{id:userId} }}),
    serviceRoleClient: async () => ({rpc: async (name:string, args:object) => {
      calls.push({name,args});
      return {data,error};
    }}),
    forge:{},
  });
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repository,createAuthRepository:()=>({})}));
  const read = (query = "") => api.request(path+query,{ headers:{authorization:"Bearer fixture"} });
  delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  assert.equal((await read()).status,404);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  for (const q of ["limit=101","limit=0","limit=1&limit=2","cursor=","cursor="+attemptId+"&cursor="+attemptId,
    "appEnvironmentId="+appEnvironmentId,"userId="+userId]) assert.equal((await read("?"+q)).status,400);
  const response = await read("?limit=1");
  assert.equal(response.status,200);
  assert.match(response.headers.get("cache-control") ?? "",/no-store/);
  assert.deepEqual(await response.json(),{appId,appEnvironmentId,...page});
  assert.deepEqual(calls,[{name:"environment_deployment_history",args:{
    p_user:userId,p_app:appId,p_environment:appEnvironmentId,p_limit:1,p_cursor:null,
  }}]);
  error = {code:"PT404"};
  assert.equal((await read("?cursor="+attemptId)).status,404);
  assert.equal((calls[1] as any).args.p_cursor,attemptId);
  error = {code:"PT400"};
  assert.equal((await read("?cursor="+randomUUID())).status,400);
  error = null;
  data.servingAttempt.appEnvironmentId = randomUUID();
  assert.equal((await read()).status,503);
});

test("only an affirmative atomic DB claim grants a single release cleanup right", async () => {
  const responses = [{data:true},{data:false},{data:true,error:{code:"55000"}},{data:"true"}];
  const store = {rpc:async (name:string,args:object) => {
    assert.equal(name,"claim_release_reclaim");
    assert.deepEqual(args,{p_app:appId,p_release:releaseId});
    return responses.shift();
  }};
  const claim = () => releases.canReclaimRelease(store,appId,releaseId);
  assert.equal(await claim(),true);
  assert.equal(await claim(),false);
  assert.equal(await claim(),false);
  assert.equal(await claim(),false);
  assert.equal(responses.length,0);
});

test("B1 cannot enumerate or delete sealed release versions",async () => {
  const requests: unknown[] = [];
  const client = {send:async (command:unknown) => {
    requests.push(command);
    return {IsTruncated:false};
  }};
  await assert.rejects(sweepVersions(client,"sealed","app-releases/"+appId+"/",AbortSignal.timeout(1000)));
  assert.equal(requests.length,0);
});
