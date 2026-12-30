import FcClient from "@alicloud/fc20230330";
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { makeDeployDeps } from "../../src/lib/app-platform/deps.js";
import { setAppPlatformForTests } from "../../src/lib/app-platform/index.js";

const target = { accountId: "123", region: "cn-hangzhou", appId: "a", environmentId: "e", functionName: "demo", functionId: "original" };
const config = { runtime: "nodejs20", environmentVariables: { TEAMCLU_DEPLOY_MARKER: "marker" } };
const current = { ...config, functionName: "demo", functionId: "original", codeChecksum: "123" };
const stable = { aliasName: "stable", versionId: "3" };
const intent = { from: "3", to: "77", operationId: "switch-1" };
function once(opts) {
  assert.equal(opts.autoretry, false);
  assert.equal(opts.maxAttempts, 1);
}
function fixture(overrides = {}, expected = config) {
  const writes: string[] = [];
  const client = {
    getFunctionWithOptions: async () => ({ body: current }),
    listTriggersWithOptions: async () => ({ body: { triggers: [] } }),
    listCustomDomainsWithOptions: async () => ({ body: { customDomains: [] } }),
    listFunctionVersionsWithOptions: async (_, req) => ({ body: req.nextToken === "v"
      ? { versions: [{ versionId: "77" }, { versionId: "90" }, { versionId: "42" }] }
      : { versions: [{ versionId: "3" }], nextToken: "v" } }),
    listAliasesWithOptions: async (_, req) => ({ body: req.nextToken === "a"
      ? { aliases: [{ aliasName: "beta", versionId: "77" }] }
      : { aliases: [stable], nextToken: "a" } }),
    listScalingConfigsWithOptions: async req => ({ body: req.nextToken === "s"
      ? { scalingConfigs: [{ functionArn: "acs:fc:cn-hangzhou:123:functions/demo/90" }] }
      : { scalingConfigs: [], nextToken: "s" } }),
    publishFunctionVersionWithOptions: async (_, req, headers, opts) => {
      once(opts);
      writes.push(req.body.description);
      return { body: { versionId: writes.length === 1 ? "99" : "9007199254740993" } };
    },
    ...overrides,
  };
  return { writes, ops: makeFcVersions(client as any, target, expected) };
}

test("identical ZIP publishes once per operation with real, non-contiguous string IDs", async () => {
  const { ops, writes } = fixture();
  assert.deepEqual(await ops.publish(target, "op-1", "123"), { target, versionId: "99" });
  assert.equal((await ops.publish(target, "op-2", "123")).versionId, "9007199254740993");
  assert.deepEqual(writes, ["teamclu:op-1", "teamclu:op-2"]);
});

test("null ZIP states require checksum + config, failures and recreated functions block writes", async () => {
  for (const change of [{ state: "Failed" }, { lastUpdateStatus: "Failed" }, { state: "Creating" },
    { runtime: "other" }, { codeChecksum: "1" }, { functionId: "replacement" }, { environmentVariables: {} }]) {
    const { ops, writes } = fixture({ getFunctionWithOptions: async () => ({ body: { ...current, ...change } }) });
    await assert.rejects(ops.publish(target, "op", "123"));
    assert.deepEqual(writes, []);
  }
  await assert.rejects(fixture({}, null).ops.publish(target, "op", "123"));
  await assert.rejects(fixture().ops.publish({ ...target, accountId: "321" }, "op", "123"));
});

test("recover the operation on page two without another write", async () => {
  const { ops, writes } = fixture({ listFunctionVersionsWithOptions: async (_, req) => ({ body: req.nextToken
    ? { versions: [{ versionId: "52", description: "teamclu:op" }] }
    : { versions: [], nextToken: "v" } }) });
  assert.equal((await ops.publish(target, "op", "123")).versionId, "52");
  assert.deepEqual(writes, []);
});

test("stable weights and all aliases/scaling pages protect referenced versions", async () => {
  const weighted = { ...stable, additionalVersionWeight: { "42": 0.05 } };
  let deletes = 0;
  const { ops } = fixture({ deleteFunctionVersionWithOptions: async () => { deletes++; }, listAliasesWithOptions: async (_, req) => ({ body: req.nextToken
    ? { aliases: [weighted] } : { aliases: [{ aliasName: "test", versionId: "77" }], nextToken: "next" } }) });
  assert.deepEqual(await ops.readStable(target), { primary: "3", weighted: ["42"] });
  assert.deepEqual(await ops.references(target), new Set(["3", "42", "77", "90"]));
  await assert.rejects(ops.switchStable(target, intent));
  await assert.rejects(ops.remove({ target, versionId: "42" }));
  assert.equal(deletes, 0);
});

test("incomplete lists and ambiguous writes fail closed without leaking SDK details", async () => {
  let attempts = 0;
  const fail = async () => { attempts++; throw Error("secret"); };
  await assert.rejects(fixture({ listAliasesWithOptions: fail }).ops.references(target), /^Error: fc_version_unverified$/);
  await assert.rejects(fixture({ listScalingConfigsWithOptions: async () => ({ body: {} }) }).ops.references(target));
  await assert.rejects(fixture({ listAliasesWithOptions: async () => ({ body: { aliases: [], nextToken: "repeat" } }) }).ops.readStable(target));
  await assert.rejects(fixture({ publishFunctionVersionWithOptions: fail }).ops.publish(target, "op", "123"), /^Error: fc_version_write_unknown$/);
  assert.equal(attempts, 2);
});

test("create, update and remove issue one non-retrying request against the checked identity", async () => {
  const calls = [];
  const { ops } = fixture({
    createAliasWithOptions: async (_, req, headers, opts) => { once(opts); calls.push(req.body.aliasName); },
    updateAliasWithOptions: async (_, alias, req, headers, opts) => { once(opts); calls.push([alias, req.body.versionId]); },
    deleteFunctionVersionWithOptions: async (_, id, headers, opts) => { once(opts); calls.push(id); },
    listAliasesWithOptions: async () => ({ body: { aliases: calls.length ? [stable] : [] } }),
    listScalingConfigsWithOptions: async () => ({ body: { scalingConfigs: [] } }),
  });
  assert.equal(await ops.readStable(target), null);
  await ops.switchStable(target, { ...intent, from: null });
  await ops.switchStable(target, intent);
  await ops.remove({ target, versionId: "90" });
  assert.deepEqual(calls, ["stable", ["stable", "77"], "90"]);
});

test("deploy deps expose the resolved provider lazily", () => {
  const { ops } = fixture();
  setAppPlatformForTests(() => ({ platform: { compute: { configured: () => true, fcVersions: () => ops } } as any }));
  try { assert.equal(makeDeployDeps().fcVersions!(config), ops); }
  finally { setAppPlatformForTests(null); }
});

test("real provider and locked SDK serialize a single write with retries disabled", async t => {
  const { resolveAliyunAppPlatform } = await import("../../src/lib/app-platform/aliyun/index.js");
  const actions = [];
  t.mock.method(FcClient.default.prototype, "callApi", async function (params, request, options) {
    assert.ok(!this._retryOptions?.retryable);
    assert.equal(this._endpoint, "123.cn-hangzhou.fc.aliyuncs.com");
    actions.push(params.action);
    if (params.action === "GetFunction") return { body: current };
    if (params.action === "ListFunctionVersions") return { body: { versions: [] } };
    once(options);
    assert.equal(params.pathname, "/2023-03-30/functions/demo/versions");
    assert.equal(request.body.description, "teamclu:op");
    return { body: { versionId: "105" } };
  });
  setAppPlatformForTests(() => resolveAliyunAppPlatform({
    ALIYUN_ACCOUNT_ID: "123", APPS_REGION: target.region, APPS_OSS_BUCKET: "fixture",
    APPS_ACCESS_KEY_ID: "fixture", APPS_ACCESS_KEY_SECRET: "fixture",
  }));
  try {
    const ops = makeDeployDeps().fcVersions!(config);
    assert.equal((await ops.publish(target, "op", "123")).versionId, "105");
    assert.deepEqual(actions, ["GetFunction", "ListFunctionVersions", "GetFunction", "PublishFunctionVersion"]);
  } finally { setAppPlatformForTests(null); }
});

test("unknown publish cannot issue a second request while visibility is uncertain", async () => {
  let attempts = 0;
  const { ops } = fixture({ publishFunctionVersionWithOptions: async () => { attempts++; throw Error("timeout"); } });
  await assert.rejects(ops.publish(target, "op", "123"), /fc_version_write_unknown/);
  await assert.rejects(ops.publish(target, "op", "123"), /fc_version_write_unknown/);
  assert.equal(attempts, 1);
});

test("direct routes, aliases, and recreated functions block deletion before any write", async () => {
  let writes = 0;
  const { ops } = fixture({
    listTriggersWithOptions: async () => ({ body: { triggers: [{ qualifier: "77" }] } }),
    listCustomDomainsWithOptions: async () => ({ body: { customDomains: [
      { routeConfig: { routes: [{ functionName: "demo", qualifier: "90" }] } },
    ] } }),
    listScalingConfigsWithOptions: async () => ({ body: { scalingConfigs: [] } }),
    listAliasesWithOptions: async () => ({ body: { aliases: [stable] } }),
    deleteFunctionVersionWithOptions: async () => { writes++; },
  });
  for (const versionId of ["3", "77", "90"]) await assert.rejects(ops.remove({ target, versionId }));
  await assert.rejects(ops.remove({ target: { ...target, functionId: "replacement" }, versionId: "77" }));
  assert.equal(writes, 0);
});

test("read serving config by numeric version after rollback, reject alias drift", async () => {
  const arn = "acs:fc:cn-hangzhou:123:functions/demo";
  const {ops} = fixture({
    getFunctionWithOptions: async (_, req) => ({ body: { ...current,
      functionArn: req.qualifier ? arn + "/" + req.qualifier : arn, runtime: req.qualifier ? "serving" : "draft" } }),
  });
  const serving = await ops.readServing!({ target, versionId: "3" });
  assert.equal(serving.runtime, "serving");
  assert.equal(serving.functionArn, arn);
  await assert.rejects(ops.readServing!({ target, versionId: "77" }));
});

const latestVars = { TEAMCLU_APP_ID: "a", TEAMCLU_APP_ENVIRONMENT_ID: "e", TEAMCLU_DEPLOY_MARKER: "old" };
const latest = {
  ...current, functionArn: "acs:fc:cn-hangzhou:123:functions/demo", environmentVariables: latestVars,
  handler: "index.handler", cpu: 0.5, memorySize: 512, timeout: 60, diskSize: 512, internetAccess: true,
  layers: [{ arn: "layer-a", size: 10 }], role: "role-a", vpcConfig: { vpcId: "vpc-a" },
};

test("readLatestBaseline reads only the bound LATEST ZIP without historical input", async t => {
  const { resolveAliyunAppPlatform } = await import("../../src/lib/app-platform/aliyun/index.js");
  const calls = [];
  t.mock.method(FcClient.default.prototype, "callApi", async function (params, request, options) {
    once(options);
    calls.push([params.action, params.pathname, request.query.qualifier]);
    return { body: { ...latest, functionArn: latest.functionArn + "/LATEST" } };
  });
  const { platform } = resolveAliyunAppPlatform({
    ALIYUN_ACCOUNT_ID: "123", APPS_REGION: target.region, APPS_OSS_BUCKET: "fixture",
    APPS_ACCESS_KEY_ID: "fixture", APPS_ACCESS_KEY_SECRET: "fixture",
  });
  const baseline = await platform!.compute.fcVersions!().readLatestBaseline!(target);
  assert.deepEqual(calls, [["GetFunction", "/2023-03-30/functions/demo", "LATEST"]]);
  assert.deepEqual(baseline, { checksum: "123", config: {
    runtime: "nodejs20", handler: "index.handler", environmentVariables: latestVars,
    cpu: 0.5, memorySize: 512, timeout: 60, diskSize: 512, internetAccess: true, role: "role-a",
    vpcConfig: { vpcId: "vpc-a" }, logConfig: undefined, customRuntimeConfig: undefined, layers: ["layer-a"],
  } });
});

test("LATEST rejects ambiguous ownership, unready functions and unsupported configs without SDK details", async () => {
  for (const drift of [
    { functionName: "other" }, { functionId: "recreated" }, { functionArn: latest.functionArn + "/7" },
    { functionArn: "acs:fc:cn-hangzhou:321:functions/demo" }, { codeChecksum: "unknown" },
    { state: "Creating" }, { lastUpdateStatus: "Failed" }, { customContainerConfig: {} }, { nasConfig: {} },
    { runtime: "custom-container" }, { handler: "" }, { layers: [{}] },
    ...[{ MASKED: null }, { TEAMCLU_APP_ID: "b" }, { TEAMCLU_APP_ENVIRONMENT_ID: undefined }, { TEAMCLU_APP_ENVIRONMENT_ID: "sibling" },
      { TEAMCLU_DEPLOY_MARKER: undefined }, { TEAMCLU_DEPLOY_MARKER: " " }, { TEAMCLU_INTERNAL_API_KEY: "secret" }]
      .map(vars => ({ environmentVariables: { ...latestVars, ...vars } })),
  ]) {
    const { ops } = fixture({ getFunctionWithOptions: async () => ({ body: { ...latest, ...drift } }) });
    await assert.rejects(ops.readLatestBaseline!(target), /^Error: fc_version_unverified$/);
  }
  const { ops } = fixture({ getFunctionWithOptions: async () => { throw Error("secret"); } });
  await assert.rejects(ops.readLatestBaseline!(target), /^Error: fc_version_unverified$/);
});

test("only an initial baseline can omit the environment marker without rewriting its configuration", async () => {
  const vars: Record<string, string> = { ...latestVars };
  delete vars.TEAMCLU_APP_ENVIRONMENT_ID;
  const { ops } = fixture({ getFunctionWithOptions: async () => ({ body: { ...latest, environmentVariables: vars } }) });
  await assert.rejects(ops.readLatestBaseline!(target));
  const baseline = await ops.readLatestBaseline!(target, true);
  assert.deepEqual(baseline.config.environmentVariables, vars);
  assert.equal(Object.hasOwn(baseline.config.environmentVariables!, "TEAMCLU_APP_ENVIRONMENT_ID"), false);
  for (const drift of [{ TEAMCLU_APP_ID: "other" }, { TEAMCLU_DEPLOY_MARKER: "" },
    { TEAMCLU_APP_ENVIRONMENT_ID: "" }, { TEAMCLU_APP_ENVIRONMENT_ID: "sibling" }]) {
    const bad = fixture({ getFunctionWithOptions: async () => ({ body: { ...latest, environmentVariables: { ...vars, ...drift } } }) });
    await assert.rejects(bad.ops.readLatestBaseline!(target, true));
  }
});

test("FC returns explicit empty NAS and OSS mount lists for ordinary ZIP functions", async () => {
  const read = (extra: object) => fixture({ getFunctionWithOptions: async () => ({
    body: { ...latest, ...extra },
  }) }).ops.readLatestBaseline!(target);
  await read({ nasConfig: { userId: -1, groupId: -1, mountPoints: [] }, ossMountConfig: { mountPoints: [] } });
  for (const key of ["nasConfig", "ossMountConfig"]) {
    for (const mountPoints of [null, {}, [{ mountDir: "/data" }]]) {
      await assert.rejects(read({ [key]: { mountPoints } }));
    }
  }
});

test("FC SDK preserves explicit empty scaling results without accepting incomplete inventory", async t => {
  const { getFcClient } = await import("../../src/lib/app-platform/aliyun/fc.js");
  const { ListScalingConfigsRequest } = await import("@alicloud/fc20230330");
  let body: object = { scalingConfigs: null };
  t.mock.method(FcClient.default.prototype, "callApi", async params => {
    assert.equal(params.action, "ListScalingConfigs");
    return { statusCode: 200, body };
  });
  const client = getFcClient({ region: target.region, accessKeyId: "fixture", accessKeySecret: "fixture",
    bucket: "fixture", env: { ALIYUN_ACCOUNT_ID: "123" } } as any);
  const read = async (nextToken?: string) => (await client.listScalingConfigsWithOptions(
    new ListScalingConfigsRequest({ functionName: target.functionName, nextToken }), {}, {} as any)).body?.scalingConfigs;
  assert.deepEqual(await read(), []);
  assert.equal(await read("another-page"), undefined);
  body = { scalingConfigs: null, nextToken: "more" };
  assert.equal(await read(), undefined);
  body = {};
  assert.equal(await read(), undefined);
  body = { scalingConfigs: [{ functionArn: latest.functionArn + "/LATEST", minInstances: 1 }] };
  assert.equal((await read())?.[0].minInstances, 1);
});
