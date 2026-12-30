import test from "node:test";
import assert from "node:assert/strict";
import { protectLatest } from "../../src/lib/app-environments/fc-switch.js";

const target = { appId:"app", environmentId:"env", functionName:"fn", functionId:"42", accountId:"123", region:"hz" };
const fence = { appId:"app", environmentId:"env", operationId:"op", attemptId:"attempt", generation:"8", token:"token" };
const config = { runtime:"nodejs20", handler:"main", memorySize:512, cpu:1, timeout:60, diskSize:512, internetAccess:true,
  environmentVariables:{TEAMCLU_APP_ID:"app",TEAMCLU_APP_ENVIRONMENT_ID:"env",TEAMCLU_DEPLOY_MARKER:"private"} };
const bound = { target, endpoint:"https://example.test", triggerId:"trigger" };
const policy = { minInstances:0 as const, login:"none" as const, routingDigest:"a".repeat(64) };
function setup(failAt = "", initialBaseline = false, vars: Record<string, string> = config.environmentVariables) {
  const snapshot = { ...config, environmentVariables: vars };
  let stable = false, attached = false;
  const events: string[] = [];
  let publisher = "";
  const run = () => protectLatest({
    initialBaseline, fence, bound, policy, deploymentId: "old",
    entry:{
      inspect:async()=>({latest:0,stable:null,trigger:{endpoint:bound.endpoint,triggerId:"trigger",
        qualifier:attached && failAt!=="attach"?"stable" as const:"LATEST" as const,policyDigest:"b".repeat(64)}}),
      verify:async(p,id)=>{assert.deepEqual(p.config,snapshot); events.push("verify-"+id)},
      scale:async()=>assert.fail(),attach:async()=>{attached=true;events.push("attach")},
    },
    versions: expected => ({
      readLatestBaseline:async()=>({checksum:"456",config:snapshot}),
      publish:async(t,id,crc)=>{assert.equal(id,publisher);assert.notEqual(id,fence.operationId);assert.equal(crc,"456");
        assert.deepEqual(expected,snapshot);events.push("pin");return {target:t,versionId:"3"}},
      readStable:async()=>stable?{primary:failAt==="alias"?"4":"3",weighted:[]}:null,
      switchStable:async()=>{stable=true;events.push("route")},
    }),
    checkpoint:async(f,step,input)=>{
      assert.deepEqual(f,fence);assert.ok(!JSON.stringify(input).includes("private"));
      if(!publisher)publisher=input.publisherId;
      assert.equal(input.publisherId,publisher);events.push(step);
      if(step===failAt && step!=="alias")throw Error("conflict");
      return step==="verified"?{fcCandidate:{...policy,from:"3",servingDeploymentId:"old",triggerId:"trigger",endpoint:bound.endpoint}}:{phase:step};
    },
  });
  return {run,events};
}
test("one deploy protects the current LATEST before admitting its candidate",async()=>{
  const {run,events}=setup();
  assert.equal((await run()).fcCandidate.from,"3");
  assert.deepEqual(events,["verify-LATEST","publish","pin","verify-3","alias","route","verify-LATEST","update","attach","verified"]);
});
for(const failure of ["publish","alias","update","attach","verified"])test("no candidate after "+failure+" failure",async()=>{
  const {run,events}=setup(failure);
  await assert.rejects(run());
  if(failure==="publish")assert.ok(!events.includes("pin"));
  if(["alias","update"].includes(failure))assert.ok(!events.includes("attach"));
});

test("a missing marker is limited to the original environment, independent of the provider", async () => {
  const old = { TEAMCLU_APP_ID: "app", TEAMCLU_DEPLOY_MARKER: "private" };
  const initial = setup("", true, old);
  assert.equal((await initial.run()).fcCandidate.from, "3");
  assert.ok(!Object.hasOwn(old, "TEAMCLU_APP_ENVIRONMENT_ID"));
  for (const rejected of [setup("", false, old),
    setup("", true, { ...old, TEAMCLU_APP_ENVIRONMENT_ID: "sibling" })]) {
    await assert.rejects(rejected.run(), /fc_entry_unverified/);
    assert.deepEqual(rejected.events, []);
  }
});
