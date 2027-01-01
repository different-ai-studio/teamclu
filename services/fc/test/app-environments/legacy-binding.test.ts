import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readCompute } from "../../src/lib/app-platform/aliyun/inventory.js";
import { checkDeletedVersions } from "../../src/lib/app-environments/cloud-evidence.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const id = "11111111-0000-0000-0000-111111111111", team = id.replace(/^1/, "2"), op = id.replace(/^1/, "3");
const account = "1234567890123456", region = "cn-hangzhou", name = "a-0123456789ab";
const endpoint = "https://example.cn-hangzhou-vpc.fcapp.run";
for (const container of [false, true]) test("sealed A1 observation with no receipt " + (container ? "image" : "ZIP"), async () => {
  const version = container ? "f".repeat(64) : "123", kind = container ? "image-sha256" : "fc-zip-checksum";
  const source = { appId: id, tenantId: team, status: "live", appCode: name, fcFunctionName: name,
    functionNamingMode: "app_code" as const, runtime: container ? "container" : "zip", endpoint, operations: [],
    history: [{ id: op, kind: "deploy", status: "succeeded", in_flight: false }], receipts: [] };
  const env: Record<string,string> = {TEAMCLU_DEPLOY_MARKER: "sample"};
  const fn = { functionId: "fn1", functionName: name, environmentVariables: env,
    functionArn: "acs:fc:" + region + ":" + account + ":functions/" + name,
    state: "Active", lastUpdateStatus: "Successful", codeChecksum: version,
    customContainerConfig: container ? {resolvedImageUri: "example.com/app@sha256:" + version} : undefined };
  const trigger = {triggerName:"http", triggerType:"http", triggerId:"tr1", httpTrigger:{urlIntranet:endpoint}};
  const client = { getFunction: async () => ({body: fn}), getTrigger: async () => ({body: trigger}) } as unknown as Parameters<typeof readCompute>[3];
  const hash = sha(JSON.stringify([account,region,team,id,name,op,"fn1","tr1",endpoint,kind,version,sha("sample")]));
  const pin = {account,region,legacyBindings:{[sha(id)]:hash}};
  const probe = () => readCompute(source, pin, undefined, client);
  const { runtime } = await probe(); assert(runtime.state === "serving");
  assert.match(runtime.id, /^legacy-adoption:/);
  await assert.rejects(readCompute(source, {account,region}, undefined, client));
  for (const [obj, key, value] of [
    [source,"tenantId",id],[source,"functionNamingMode","legacy"],[source,"status","deploy_error"],
    [source,"receipts",[{}]],[source,"operations",["pending"]],[source.history[0],"status","failed"],
    [source.history[0],"in_flight",true],[source.history[0],"id",id],[fn,"functionId","recreated"],
    [trigger,"triggerId","replaced"],[trigger.httpTrigger,"urlIntranet",endpoint+"x"],
    [env,"TEAMCLU_APP_ID",team],[env,"TEAMCLU_APP_ENVIRONMENT_ID",id],[env,"TEAMCLU_DEPLOY_MARKER","different"],
    container ? [fn,"customContainerConfig",{resolvedImageUri:"example.com/app@sha256:"+"a".repeat(64)}] :
      [fn,"codeChecksum","999"],
  ] as [object,string,unknown][]) {
    const saved = Object.getOwnPropertyDescriptor(obj,key);
    Reflect.set(obj,key,value);
    await assert.rejects(probe(), /inventory_evidence_unverified/, key);
    if (saved) Object.defineProperty(obj,key,saved);
    else Reflect.deleteProperty(obj,key);
  }
});

test("A1 deleted version evidence rejects substitutions, resurrection and ambiguous latest", () => {
  const row = (version:string, latest:boolean, deleted:boolean) =>
    JSON.stringify([account,region,"bucket","apps/"+id+"/","code.zip",version,latest,deleted,0]);
  const history = row("1",false,false), marker = row("2",true,true);
  const seal = (rows:string[]) => sha(JSON.stringify([...rows].sort()));
  const proof = {prefixes:1,versions:2,deletes:1,latest:1,active:0,detailDigest:seal([history,marker])};
  checkDeletedVersions([marker,history],1,proof);
  assert.throws(() => checkDeletedVersions([row("3",false,false),marker],1,proof));
  for (const rows of [[row("1",true,false),row("2",false,true)], [history,row("2",false,true)],
    [row("1",true,true),marker]]) {
    assert.throws(() => checkDeletedVersions(rows,1,{...proof,detailDigest:seal(rows)}));
  }
});
