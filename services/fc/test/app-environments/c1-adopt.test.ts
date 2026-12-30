import { CustomRuntimeConfig, VPCConfig } from "@alicloud/fc20230330";
import { fcGatewayPolicy } from "../../src/lib/apps-vanity.js";
import { readCompute } from "../../src/lib/app-platform/aliyun/inventory.js";

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { createFcAdoption, type EntryPlan } from "../../src/lib/app-environments/fc-adopt.js";
import { originJwks, ORIGIN_VERSION_CLAIM_MAPPING } from "../../src/lib/apps-origin-auth.js";

const target = { accountId: "123", region: "cn-hangzhou", appId: "3bfbd199-a447-4f56-888a-b5b838211225",
  environmentId: "env", functionName: "demo", functionId: "original" };
const origin = { appId: target.appId, slug: "demo" };
const originAuth = { activeKey: { version: "v1", masterKey: Buffer.alloc(32, 5) }, routeDomain: "origins.example.test" };
const endpoint = "https://demo.cn-hangzhou-vpc.fcapp.run";
const fence = { appId: target.appId, environmentId: "env", operationId: "op", generation: "10", attemptId: null, token: null };
const ref = { target, versionId: "88" };
const config = { runtime: "nodejs20", handler: "index.handler", memorySize: 512, cpu: 0.5, timeout: 60, diskSize: 512, internetAccess: true,
  environmentVariables: { TEAMCLU_APP_ID: target.appId, TEAMCLU_APP_ENVIRONMENT_ID: "env", TEAMCLU_DEPLOY_MARKER: "old" } };
const arn = "acs:fc:cn-hangzhou:123:functions/demo";

function fixture(minInstances: 0 | 1 = 0) {
  const writes: string[] = [], journal = [];
  const plan: EntryPlan = { mode: "adopt", target, versionId: null, config, checksum: "123", minInstances,
    endpoint, triggerId: "tr", login: "platform", routingDigest: "a".repeat(64) };
  const jwt = { authType: "jwt", disableURLInternet: true, methods: ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"],
    authConfig: { JWKS: originJwks(originAuth, target.appId), TokenLookup: "header:X-Teamclu-Origin-Authorization:Bearer ",
      ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING } };
  const trigger = { status: "Enabled", triggerType: "http", triggerName: "http", triggerId: "tr", qualifier: "LATEST",
    httpTrigger: { urlIntranet: endpoint }, triggerConfig: JSON.stringify(jwt) };
  const state = { fn: { functionId: "original", functionName: "demo", functionArn: arn, codeChecksum: "123", ...config },
    triggers: [trigger], aliases: [], domains: [], versions: [], scaling: [{ functionArn: arn + "/LATEST", minInstances }] };
  const client = {
    getFunctionWithOptions: async (_name: string, _request: { qualifier?: string }) => ({ body: state.fn }),
    listTriggersWithOptions: async () => ({ body: { triggers: state.triggers } }),
    getTriggerWithOptions: async () => ({ body: trigger }),
    listCustomDomainsWithOptions: async () => ({ body: { customDomains: state.domains } }),
    listScalingConfigsWithOptions: async () => ({ body: { scalingConfigs: state.scaling } }),
    listFunctionVersionsWithOptions: async () => ({ body: { versions: state.versions } }),
    listAliasesWithOptions: async () => ({ body: { aliases: state.aliases } }),
    publishFunctionVersionWithOptions: async (_, req) => {
      writes.push("publish");
      state.versions.push({ versionId: "88", description: req.body.description });
      return { body: state.versions[0] };
    },
    createAliasWithOptions: async (_, req) => { writes.push("alias"); state.aliases.push(req.body); },
    putScalingConfigWithOptions: async (_, req, headers, opts) => {
      assert.equal(opts.autoretry, false);
      assert.equal(req.qualifier, "stable");
      writes.push("scale");
      state.scaling.push({ functionArn: arn + "/stable", minInstances: req.body.minInstances });
    },
    updateTriggerWithOptions: async (_, name, req, headers, opts) => {
      assert.equal(opts.maxAttempts, 1);
      assert.equal(name, "http");
      assert.equal(req.body.triggerConfig, undefined);
      writes.push("update");
      trigger.qualifier = req.body.qualifier;
    },
    createTriggerWithOptions: async (_, req) => {
      writes.push("create");
      Object.assign(trigger, req.body);
      state.triggers.push(trigger);
    },
  };
  const ops = makeFcOps(client, { bucket: "b", role: undefined, region: target.region, originAuth });
  const deps = { entry: ops.stableEntry(origin), versions: makeFcVersions(client as any, target, config),
    load: async () => ({ ...plan }), checkpoint: async (_, step, evidence) => { journal.push([step, evidence]); } };
  return { plan, trigger, jwt, state, writes, journal, deps, client, adopt: () => createFcAdoption(deps).adoptStable(fence, target) };
}

for (const min of [0, 1] as const) test("adopt private JWT in place preserving login and capacity " + min, async () => {
  const f = fixture(min);
  assert.deepEqual(await f.adopt(), ref);
  assert.deepEqual(f.writes, ["publish", "alias", ...(min ? ["scale"] : []), "update"]);
  assert.equal(f.trigger.qualifier, "stable");
  assert.equal(f.journal.at(-1)[0], "verified");
  assert.equal(f.journal.at(-1)[1].endpoint, endpoint);
  assert.doesNotMatch(JSON.stringify(f.journal), /JWKS|TEAMCLU_DEPLOY_MARKER/);
  Object.assign(f.plan, { mode: "stable", versionId: "88" });
  f.writes.length = 0;
  assert.deepEqual(await f.adopt(), ref);
  assert.deepEqual(f.writes, []);
});

test("first site requires a checked numeric candidate and a separate private creation", async () => {
  const f = fixture();
  Object.assign(f.plan, { mode: "first", endpoint: null, triggerId: null, versionId: "88" });
  f.state.triggers = [];
  f.state.versions.push({ versionId: "88" });
  const entry = createFcAdoption(f.deps);
  await assert.rejects(entry.ensureStableEntry(fence, { target, versionId: "89" }));
  await entry.ensureStableEntry(fence, ref);
  assert.deepEqual(f.writes, ["alias", "create"]);
  assert.equal(f.trigger.qualifier, "stable");
  assert.deepEqual(JSON.parse(f.trigger.triggerConfig), f.jwt);
});

test("missing or conflicting identity, topology, auth, policy or artifact stops before publish", async () => {
  for (const mutate of [
    f => f.state.fn = null, f => f.state.fn.functionId = "recreated", f => f.plan.checksum = null,
    f => f.state.aliases.push({ aliasName: "stable", versionId: "88" }),
    f => f.state.triggers.push({ triggerType: "timer" }), f => f.state.scaling[0].minInstances = 2,
    f => f.state.scaling[0].scheduledPolicies = [{}], f => f.plan.login = "unknown", f => f.plan.endpoint += "/wrong",
    f => f.state.domains.push({ domainName: "direct.test", routeConfig: { routes: [{ functionName: "demo" }] } }),
    f => f.trigger.triggerConfig = JSON.stringify({ ...f.jwt, methods: ["GET"] }),
    f => f.trigger.triggerConfig = JSON.stringify({ ...f.jwt, authType: "anonymous" }),
    f => f.trigger.triggerConfig = JSON.stringify({ ...f.jwt, disableURLInternet: false }),
    f => f.state.fn.environmentVariables = { ...config.environmentVariables, EXTRA: "secret" },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.adopt());
    assert.deepEqual(f.writes, []);
  }
});

test("post-write URL drift remains unresolved without replacement or rollback", async () => {
  const f = fixture();
  const update = f.client.updateTriggerWithOptions;
  f.client.updateTriggerWithOptions = async (...args) => { await update(...args); f.trigger.httpTrigger.urlIntranet = "https://other.cn-hangzhou-vpc.fcapp.run"; };
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, ["publish", "alias", "update"]);
  assert.equal(f.journal.at(-1)[0], "update");
});

test("durable fence rejection before alias prevents all subsequent writes", async () => {
  const f = fixture();
  f.deps.checkpoint = async (_, step) => { if (step === "alias") throw Error("stale"); };
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, ["publish"]);
});

test("gateway login scope, rules and verified domains participate in the routing digest", () => {
  const app = { id: target.appId, slug: "demo", environmentId: "env", initialEnvironmentId: "env", orgId: "org",
    authMode: "platform", authScope: "all", authAudience: "org", authRules: [], customDomain: null, customDomainVerifiedAt: null };
  const policy = (patch = {}) => fcGatewayPolicy({ ...app, ...patch }, { APPS_PUBLIC_DOMAIN: "apps.example.test" });
  assert.equal(policy().login, "platform");
  assert.notEqual(policy().routingDigest, policy({ authAudience: "any" }).routingDigest);
  assert.notEqual(policy().routingDigest, policy({ customDomain: "demo.example.test", customDomainVerifiedAt: "today" }).routingDigest);
  assert.throws(() => policy({ authMode: "third" }));
  assert.throws(() => policy({ authRules: [{}] }));
});

test("normal sync only verifies the stable private trigger and refuses legacy writes", async () => {
  const f = fixture();
  await f.adopt();
  const ops = makeFcOps(f.client, { bucket: "b", role: undefined, region: target.region, originAuth,
    fcEntry: { mode: "stable", ref, endpoint, triggerId: "tr", minInstances: 0, origin } });
  assert.equal(await ops.ensurePrivateOrigin("demo", origin), endpoint);
  assert.deepEqual(await ops.setMinInstances("demo", 0), { changed: false });
  await assert.rejects(ops.setMinInstances("demo", 1));
  await assert.rejects(ops.ensureHttpTrigger("demo"));
  f.trigger.qualifier = "LATEST";
  await assert.rejects(ops.ensurePrivateOrigin("demo", origin));
  assert.deepEqual(f.writes, ["publish", "alias", "update"]);
});

test("inventory requires an explicit stable receipt and reads the serving version instead of LATEST", async () => {
  const f = fixture();
  await f.adopt();
  const receipt = { functionId: "original", attempt: "old", revision: null, kind: "fc-zip-checksum", artifact: "123" };
  const read = (extra = {}) => readCompute({ ...origin, fcFunctionName: "demo", endpoint, status: "live", functionNamingMode: "legacy" } as any,
    { account: target.accountId, region: target.region }, { ...receipt, ...extra }, {
      getFunction: async (_, req) => ({ body: req.qualifier === "88" ? f.state.fn : { ...f.state.fn, codeChecksum: "124" } }),
      getTrigger: async () => ({ body: f.trigger }), getAlias: async () => ({ body: f.state.aliases[0] }),
    } as any);
  await assert.rejects(read());
  assert.equal((await read({ stableVersionId: "88" })).runtime.state, "serving");
  f.state.aliases[0].additionalVersionWeight = { "87": 0.1 };
  await assert.rejects(read({ stableVersionId: "88" }));
});

test("preflight is read-only and adoption repeats the check under the fence", async () => {
  const f = fixture();
  const entry = createFcAdoption(f.deps);
  await entry.preflightAdoption(f.plan);
  assert.deepEqual([f.journal, f.writes], [[], []]);
  f.trigger.status = "Disabled";
  await assert.rejects(entry.preflightAdoption(f.plan));
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, []);
});

test("readback of a different numeric version configuration blocks alias creation", async () => {
  const f = fixture();
  f.client.getFunctionWithOptions = async (_, req) => ({ body: req.qualifier === "88"
    ? { ...f.state.fn, timeout: 1 } : f.state.fn });
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, ["publish"]);
});

test("ambiguous write keeps journal pending and does not retry or leak provider details", async () => {
  const f = fixture();
  f.client.updateTriggerWithOptions = async () => { f.writes.push("timeout"); throw Error("private"); };
  await assert.rejects(f.adopt(), /^Error: fc_entry_write_unknown$/);
  assert.deepEqual(f.writes, ["publish", "alias", "timeout"]);
  assert.equal(f.journal.at(-1)[0], "update");
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, ["publish", "alias", "timeout"]);
});

test("only exclusive function and trigger bindings for the serving deployment support adoption", async () => {
  const { existingFcEntry } = await import("../../src/lib/app-environments/resources.js");
  const r = { ...target, account: target.accountId, currentDeploymentId: "serving", bindings: [
    { purpose: "function", external_id: "original", is_exclusive: true },
    { purpose: "trigger", external_id: "tr", is_exclusive: true },
    { purpose: "endpoint", external_id: new URL(endpoint).hostname, is_exclusive: true },
  ] } as any;
  assert.deepEqual(existingFcEntry(r, "serving", endpoint), { target, triggerId: "tr", endpoint });
  assert.throws(() => existingFcEntry(r, "old", endpoint));
  r.bindings[1].is_exclusive = false;
  assert.throws(() => existingFcEntry(r, "serving", endpoint));
});

for (const phase of ["LATEST", "88"]) test("undeclared effective configuration on " + phase + " blocks adoption", async () => {
  for (const extra of [
    { role: "acs:ram::123:role/unexpected" },
    { layers: [{ arn: "unexpected" }] },
    { vpcConfig: { vpcId: "other" } },
    { customRuntimeConfig: { command: ["unexpected"] } },
    { logConfig: { project: "other", logstore: "extra" } },
    { nasConfig: { mountPoints: [{ mountDir: "/mnt" }] } },
  ]) {
    const f = fixture();
    f.client.getFunctionWithOptions = async (_, req) => ({ body: (req.qualifier ?? "LATEST") === phase
      ? { ...f.state.fn, ...extra } : f.state.fn });
    await assert.rejects(f.adopt(), /fc_entry_unverified/, JSON.stringify(extra));
    assert.deepEqual(f.writes, phase === "LATEST" ? [] : ["publish"]);
  }
});

test("effective config permits empty role and layer metadata but rejects extra nested fields", async () => {
  const f = fixture();
  const declared = { layers: ["layer-a"], customRuntimeConfig: { command: ["node"], port: 9000 },
    vpcConfig: { vpcId: "vpc-1", vSwitchIds: ["sw-1"], securityGroupId: "sg" } };
  f.plan.config = { ...config, layers: declared.layers,
    customRuntimeConfig: new CustomRuntimeConfig(declared.customRuntimeConfig),
    vpcConfig: new VPCConfig(declared.vpcConfig) };
  Object.assign(f.state.fn, declared, { role: "", layers: [{ arn: "layer-a", size: 123 }] });
  await createFcAdoption(f.deps).preflightAdoption(f.plan);
  Object.assign(f.state.fn, { vpcConfig: { ...declared.vpcConfig, role: "other" } });
  await assert.rejects(f.adopt());
  Object.assign(f.state.fn, { vpcConfig: declared.vpcConfig,
    customRuntimeConfig: { ...declared.customRuntimeConfig, args: ["unexpected"] } });
  await assert.rejects(f.adopt());
  assert.deepEqual(f.writes, []);
});

test("only missing initial HTTP bindings may be discovered from the matching LATEST endpoint", async () => {
  const { baselineEntry, existingFcEntry } = await import("../../src/lib/app-environments/resources.js");
  const r = { ...target, account: target.accountId, currentDeploymentId: "serving", initial: true,
    bindings: [{ purpose: "function", external_id: target.functionId, is_exclusive: true }] } as any;
  const trigger = { qualifier: "LATEST" as const, triggerId: "tr", endpoint, policyDigest: "1".repeat(64) };
  const inspect = async () => ({ latest: 0, stable: null, trigger });
  assert.deepEqual(await baselineEntry(r, "serving", endpoint, { inspect }), { target, endpoint, triggerId: "tr" });
  assert.throws(() => existingFcEntry(r, "serving", endpoint));
  for (const drift of [{ endpoint: "https://other" }, { qualifier: "stable" as const }, { triggerId: "" }]) {
    await assert.rejects(baselineEntry(r, "serving", endpoint, {
      inspect: async () => ({ ...await inspect(), trigger: { ...trigger, ...drift } }),
    }));
  }
  for (const initial of [false, undefined]) {
    await assert.rejects(baselineEntry({ ...r, initial }, "serving", endpoint, { inspect }));
  }
  r.bindings.push({ purpose: "trigger", external_id: "prior", is_exclusive: false });
  await assert.rejects(baselineEntry(r, "serving", endpoint, { inspect }));
  r.bindings[1].is_exclusive = true;
  assert.equal((await baselineEntry(r, "serving", endpoint, { inspect })).triggerId, "prior");
});

test("first publish waits for empty trigger inventory once and fails closed on timeout", async () => {
  const { client, deps, writes } = fixture();
  let calls = 0;
  Object.assign(client, {
    listTriggersWithOptions: async (_name, req, _headers, runtime) => {
      calls++;
      assert.equal(req.limit, 1);
      assert.equal(runtime.connectTimeout, 18_000);
      assert.equal(runtime.readTimeout, 18_000);
      assert.equal(runtime.maxAttempts, 1);
      assert.equal(runtime.autoretry, false);
      if (calls > 1) throw new Error("RequestTimeoutError");
      return { body: { triggers: [] } };
    },
  });
  assert.equal((await deps.entry.inspect(target)).trigger, null);
  await assert.rejects(deps.entry.inspect(target), /fc_entry_unverified/);
  assert.equal(calls, 2);
  assert.deepEqual(writes, []);
});
