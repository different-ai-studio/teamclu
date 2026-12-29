import { originJwks, type OriginAuthConfig } from "../../src/lib/apps-origin-auth.js";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeFcOps, fcEndpoint, accountIdFromRoleArn, readAppsFcVpcConfig } from "../../src/lib/app-platform/aliyun/fc.js";

const TARGET = { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "app-a" };
const DOMAIN = "app-a-76af539e.origins.test";
const ORIGIN: OriginAuthConfig = {
  activeKey: { version: "v2", masterKey: Buffer.alloc(32, 42) },
  previousKey: { version: "v1", masterKey: Buffer.alloc(32, 43) },
  routeDomain: "origins.test",
};
function protectedTrigger(name = "http") {
  return { triggerName: name, triggerType: "http", triggerConfig: JSON.stringify({ disableURLInternet: true, authType: "anonymous", methods: ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"] }) };
}
function protectedDomain(domainName = DOMAIN, functionName = "tc-app-1") {
  return { domainName, protocol: "HTTP", routeConfig: { routes: [{ path: "/*", functionName, qualifier: "LATEST" }] },
    authConfig: { authType: "jwt", authInfo: JSON.stringify({ jwks: originJwks(ORIGIN, TARGET.appId), tokenLookup: "header:X-Teamclu-Origin-Authorization:Bearer ", claimPassBy: "header:version:X-Teamclu-Origin-Version" }) } };
}
const OPS_CONFIG = { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN };
test("existing domains use FC's observed DomainNameAlreadyExists code to update and verify protection", async () => {
  const { client, calls } = fakeClient({ createCustomDomain: async () => {
    throw { code: "DomainNameAlreadyExists", statusCode: 409 };
  } });
  assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain("tc-app-1", DOMAIN, TARGET), `http://${DOMAIN}`);
  assert.ok(calls.some(call => call[0] === "updateCustomDomain"));
  assert.ok(calls.some(call => call[0] === "getCustomDomain"));
});
test('readback rejects a Bearer prefix that would leave a space in the extracted JWT', async () => {
  const domain = protectedDomain();
  const info = JSON.parse(domain.authConfig.authInfo);
  info.tokenLookup = 'header:X-Teamclu-Origin-Authorization:Bearer';
  domain.authConfig.authInfo = JSON.stringify(info);
  const { client } = fakeClient({ getCustomDomain: async () => ({ body: domain }) });
  const result = await makeFcOps(client, OPS_CONFIG).readOriginSecurity('tc-app-1', DOMAIN, TARGET);
  assert.equal(result.status, 'drift');
  assert.ok(result.driftFields.includes('authConfig.TokenLookup'));
});
test('uppercase JWT configuration is not accepted as protected provider readback', async () => {
  const domain = protectedDomain();
  domain.authConfig.authInfo = JSON.stringify({
    JWKS: originJwks(ORIGIN, TARGET.appId),
    TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer',
    ClaimPassBy: '',
  });
  const { client } = fakeClient({ getCustomDomain: async () => ({ body: domain }) });
  const result = await makeFcOps(client, OPS_CONFIG).readOriginSecurity('tc-app-1', DOMAIN, TARGET);
  assert.equal(result.status, 'drift');
  assert.ok(result.driftFields.includes('authConfig.JWKS'));
  assert.ok(result.driftFields.includes('authConfig.TokenLookup'));
});
test('managed HTTP domain uses JWT without requiring a certificate', async () => {
  const { client, calls } = fakeClient();
  const endpoint = await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET);
  assert.equal(endpoint, `http://${DOMAIN}`);
  const body = calls.find(c => c[0] === 'createCustomDomain')?.[1].body;
  assert.equal(body.protocol, 'HTTP');
  assert.equal(body.certConfig, undefined);
  assert.equal(body.authConfig.authType, 'jwt');
  assert.deepEqual(Object.keys(JSON.parse(body.authConfig.authInfo)).sort(), ['claimPassBy', 'jwks', 'tokenLookup']);
});

const NODE_DECL = {
  build: { kind: "node" as const, output: ".output" },
  start: {
    fcRuntime: "custom.debian10",
    command: ["/opt/nodejs20/bin/node"],
    args: ["server/index.mjs"],
    port: 9000,
    layers: ["Nodejs20:3"],
  },
};

function fakeClient(overrides: Record<string, any> = {}) {
  const calls: any[] = [];
  const base = {
    async getFunction(name: string) { calls.push(["getFunction", name]); return { body: { functionName: name } }; },
    async createFunction(req: any) { calls.push(["createFunction", req]); return { body: {} }; },
    async updateFunction(name: string, req: any) { calls.push(["updateFunction", name, req]); return { body: {} }; },
    async createFunctionWithOptions(req: any, _headers: any, runtime: any) {
      calls.push(["createFunctionRuntime", runtime]);
      return base.createFunction(req);
    },
    async updateFunctionWithOptions(name: string, req: any, _headers: any, runtime: any) {
      calls.push(["updateFunctionRuntime", runtime]);
      return base.updateFunction(name, req);
    },
    async createTrigger(name: string, req: any) { calls.push(["createTrigger", name, req]); return { body: {} }; },
    async updateTrigger(name: string, trig: string, req: any) { calls.push(["updateTrigger", name, trig, req]); return { body: {} }; },
    async getTrigger(name: string, trig: string) { calls.push(["getTrigger", name, trig]); return { body: protectedTrigger() }; },
    async getCustomDomain(name: string) { calls.push(["getCustomDomain", name]); return { body: protectedDomain(name) }; },
    async createCustomDomain(req: any) { calls.push(["createCustomDomain", req]); return { body: {} }; },
    async updateCustomDomain(name: string, req: any) { calls.push(["updateCustomDomain", name, req]); return { body: {} }; },
    async listTriggers(name: string, req: any) { calls.push(["listTriggers", name, req]); return { body: { triggers: [protectedTrigger()] } }; },
    async listCustomDomains(req: any) { calls.push(["listCustomDomains", req]); return { body: { customDomains: [protectedDomain()] } }; },
  };
  return { client: { ...base, ...overrides }, calls };
}

test("ensureFunction creates when GetFunction 404s", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" } });
  assert.ok(calls.some((c) => c[0] === "createFunction"));
  assert.ok(!calls.some((c) => c[0] === "updateFunction"));
});

test("a timed-out create only succeeds after GetFunction confirms this deployment and image digest", async () => {
  const image = "registry.example/apps/a@sha256:" + "a".repeat(64);
  const notFound = { code: "FunctionNotFound", statusCode: 404 };
  let submitted: any;
  let reads = 0;
  const { client, calls } = fakeClient({
    getFunction: async () => {
      if (++reads === 1) throw notFound;
      return { body: {
        ...submitted,
        state: "Active",
        lastUpdateStatus: "Successful",
        customContainerConfig: { ...submitted.customContainerConfig, resolvedImageUri: image },
      } };
    },
    createFunctionWithOptions: async (request: any, _headers: any, runtime: any) => {
      calls.push(["createFunctionWithOptions", request, runtime]);
      submitted = request.body;
      throw Object.assign(new Error("connection timed out"), { code: "ConnectTimeout" });
    },
  });
  await makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: { build: { kind: "container", output: "." }, start: { port: 8080 } },
    image, ossObjectName: "", env: { PORT: "8080" },
  });
  assert.equal(calls.filter(call => call[0] === "createFunctionWithOptions").length, 1);
  assert.equal(calls.filter(call => call[0] === "updateFunction").length, 0);
  assert.ok(reads > 1);
  const runtime = calls.find(call => call[0] === "createFunctionWithOptions")?.[2];
  assert.ok(runtime.connectTimeout >= 5000 && runtime.connectTimeout <= 15000);
  assert.ok(runtime.readTimeout > 10000 && runtime.readTimeout <= 120000);
});

test("a timed-out update cannot accept an old Active/Successful function", async () => {
  let reads = 0;
  const old = { functionName: "tc-app-1", state: "Active", lastUpdateStatus: "Successful",
    runtime: "custom-container", environmentVariables: { PORT: "8080" },
    customContainerConfig: { image: "registry.example/apps/a:old", port: 8080 } };
  const { client } = fakeClient({
    getFunction: async () => { reads++; return { body: old }; },
    updateFunctionWithOptions: async () => { throw Object.assign(new Error("read timed out"), { code: "SDK.TimeoutError" }); },
  });
  await assert.rejects(() => makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: { build: { kind: "container", output: "." }, start: { port: 8080 } },
    image: "registry.example/apps/a:new", ossObjectName: "", env: { PORT: "8080" },
  }), /timed out/);
  assert.ok(reads > 1, "the old function was checked but never accepted");
});

for (const image of [
  "registry.example/apps/a@sha256:" + "a".repeat(64),
  "registry.example/apps/a:latest",
]) {
test(`a matching marker cannot reconcile a container write without a matching expected digest (${image.includes("@") ? "different digest" : "tag only"})`, async () => {
  let submitted: any;
  const { client } = fakeClient({
    getFunction: async () => {
      if (!submitted) throw { code: "FunctionNotFound", statusCode: 404 };
      return { body: { ...submitted, state: "Active", lastUpdateStatus: "Successful",
        customContainerConfig: { ...submitted.customContainerConfig,
          resolvedImageUri: "registry.example/apps/a@sha256:" + "b".repeat(64) } } };
    },
    createFunctionWithOptions: async (request: any) => {
      submitted = request.body;
      throw Object.assign(new Error("connection timed out"), { code: "ConnectTimeout" });
    },
  });
  await assert.rejects(() => makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: { build: { kind: "container", output: "." }, start: { port: 8080 } },
    image, ossObjectName: "", env: { PORT: "8080" },
  }), /timed out/);
});
}

test("an unclear timed-out write never retries the write", async () => {
  let writes = 0;
  let reads = 0;
  const { client } = fakeClient({
    getFunction: async () => { reads++; if (reads > 1) throw new Error("provider still processing"); return { body: { functionName: "tc-app-1" } }; },
    updateFunctionWithOptions: async () => { writes++; throw Object.assign(new Error("read timed out"), { code: "SDK.TimeoutError" }); },
  });
  await assert.rejects(() => makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" },
  }), /timed out/);
  assert.equal(writes, 1);
  assert.ok(reads > 1);
});

test("a definite FC write failure does not enter reconciliation", async () => {
  let reads = 0;
  const { client } = fakeClient({
    getFunction: async () => { reads++; return { body: { functionName: "tc-app-1" } }; },
    updateFunctionWithOptions: async () => { throw Object.assign(new Error("invalid image"), { code: "InvalidArgument", statusCode: 400 }); },
  });
  await assert.rejects(() => makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" },
  }), /invalid image/);
  assert.equal(reads, 1);
});

test("a failed status for this write is treated as a definite FC failure", async () => {
  let submitted: any;
  const { client } = fakeClient({
    getFunction: async () => ({ body: submitted
      ? { ...submitted, functionName: "tc-app-1", state: "Active", lastUpdateStatus: "Failed" }
      : { functionName: "tc-app-1", state: "Active", lastUpdateStatus: "Successful" } }),
    updateFunctionWithOptions: async (_name: string, request: any) => {
      submitted = request.body;
      throw Object.assign(new Error("read timed out"), { code: "SDK.TimeoutError" });
    },
  });
  await assert.rejects(() => makeFcOps(client, OPS_CONFIG).ensureFunction("tc-app-1", {
    declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" },
  }), (error: any) => error.code === "FunctionUpdateFailed");
});

test("ensureFunction updates code when the function already exists", async () => {
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" } });
  assert.ok(calls.some((c) => c[0] === "updateFunction"));
  assert.ok(!calls.some((c) => c[0] === "createFunction"));
});

test("new functions use the configured FC resource group", async () => {
  const resourceGroupId = "rg-dev-app-fc";
  const { client, calls } = fakeClient({
    getFunction: async () => { throw new Error("a missing function cannot be read with group-only permissions"); },
    listFunctions: async (req: any) => {
      assert.equal(req.resourceGroupId, resourceGroupId);
      assert.equal(req.functionName, "tc-app-1");
      return { body: { functions: [] } };
    },
  });
  const ops = makeFcOps(client, { ...OPS_CONFIG, resourceGroupId });
  await ops.ensureFunction("tc-app-1", {
    declaration: NODE_DECL,
    ossObjectName: "apps/1/code.zip",
    env: { PORT: "9000" },
  });
  const create = calls.find((call) => call[0] === "createFunction")[1].body;
  assert.equal(create.resourceGroupId, resourceGroupId);
});

test("existing functions in the configured resource group are updated", async () => {
  const { client, calls } = fakeClient({
    listFunctions: async () => ({ body: { functions: [{ functionName: "tc-app-1" }] } }),
  });
  const ops = makeFcOps(client, { ...OPS_CONFIG, resourceGroupId: "rg-dev-app-fc" });
  await ops.ensureFunction("tc-app-1", {
    declaration: NODE_DECL,
    ossObjectName: "apps/1/code.zip",
    env: { PORT: "9000" },
  });
  assert.ok(calls.some(([operation, name]) => operation === "updateFunction" && name === "tc-app-1"));
  assert.ok(!calls.some(([operation]) => operation === "createFunction"));
});

test("ensureFunction passes the declared FC runtime and start config through on create", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" } });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.equal(create.runtime, NODE_DECL.start.fcRuntime);
  assert.deepEqual(create.customRuntimeConfig.command, NODE_DECL.start.command);
  assert.deepEqual(create.customRuntimeConfig.args, NODE_DECL.start.args);
  assert.equal(create.customRuntimeConfig.port, NODE_DECL.start.port);
  assert.deepEqual(create.layers, ["acs:fc:cn-shenzhen:official:layers/Nodejs20/versions/3"]);
});

test("an explicit empty layers list attaches no layer", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", {
    declaration: { ...NODE_DECL, start: { ...NODE_DECL.start, layers: [] } },
    ossObjectName: "apps/1/code.zip",
    env: {},
  });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.deepEqual(create.layers, []);
});

test("a python declaration gets its declared Python layer and command", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  const declaration = {
    build: { kind: "python" as const, output: "." },
    start: { fcRuntime: "custom.debian12", command: ["python3"], args: ["app.py"], port: 8080, layers: ["Python310:3"] },
  };
  await ops.ensureFunction("tc-app-1", { declaration, ossObjectName: "apps/1/code.zip", env: {} });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.equal(create.runtime, "custom.debian12");
  assert.deepEqual(create.customRuntimeConfig.command, ["python3"]);
  assert.deepEqual(create.customRuntimeConfig.args, ["app.py"]);
  assert.deepEqual(create.layers, ["acs:fc:cn-shenzhen:official:layers/Python310/versions/3"]);
});

test("ensureFunction re-sends the layer and start command on the update path", async () => {
  // Functions created before the layer existed boot with a command that cannot
  // resolve. A code-only update would leave them broken through every redeploy
  // the user tries — the update has to repair the config, not just the code.
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  const declaration = {
    ...NODE_DECL,
    start: {
      fcRuntime: "custom.debian12",
      command: ["/bin/sh"],
      args: ["start-server"],
      port: 8081,
      layers: [],
    },
  };
  await ops.ensureFunction("tc-app-1", { declaration, ossObjectName: "apps/1/code.zip", env: { PORT: "8081" } });
  const upd = calls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(upd.runtime, "custom.debian12");
  assert.deepEqual(upd.customRuntimeConfig.command, ["/bin/sh"]);
  assert.deepEqual(upd.customRuntimeConfig.args, ["start-server"]);
  assert.equal(upd.customRuntimeConfig.port, 8081);
  assert.deepEqual(upd.layers, []);
});

test("ensureFunction re-sends environmentVariables on the update path", async () => {
  // A redeploy rotates the app's DB password, so the env must be rewritten
  // alongside the code rather than assumed to survive.
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", {
    declaration: NODE_DECL,
    ossObjectName: "apps/1/code.zip",
    env: { PORT: "9000", DATABASE_URL: "postgres://app_x:new-pw@h/teamclu_apps" },
  });
  const upd = calls.find((c) => c[0] === "updateFunction");
  assert.ok(upd, "updateFunction was called");
  assert.equal(upd[2].body.environmentVariables.DATABASE_URL, "postgres://app_x:new-pw@h/teamclu_apps");
});

test("ensureFunction attaches VPC config on create and update when configured", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const vpc = { vpcId: "vpc-apps", vSwitchIds: ["vsw-apps"], securityGroupId: "sg-apps" };
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", vpc });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" } });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.equal(create.vpcConfig.vpcId, "vpc-apps");
  assert.deepEqual(create.vpcConfig.vSwitchIds, ["vsw-apps"]);
  assert.equal(create.vpcConfig.securityGroupId, "sg-apps");
  assert.equal(create.internetAccess, true);

  const { client: existing, calls: updateCalls } = fakeClient();
  const ops2 = makeFcOps(existing as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", vpc });
  await ops2.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: { PORT: "9000" } });
  const upd = updateCalls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(upd.vpcConfig.vpcId, "vpc-apps");
});

test("readAppsFcVpcConfig requires all three variables together", () => {
  const prev = {
    vpc: process.env.APPS_FC_VPC_ID,
    vsw: process.env.APPS_FC_VSWITCH_ID,
    sg: process.env.APPS_FC_SECURITY_GROUP_ID,
  };
  delete process.env.APPS_FC_VPC_ID;
  delete process.env.APPS_FC_VSWITCH_ID;
  delete process.env.APPS_FC_SECURITY_GROUP_ID;
  try {
    assert.equal(readAppsFcVpcConfig(), undefined);
    process.env.APPS_FC_VPC_ID = "vpc-1";
    assert.throws(() => readAppsFcVpcConfig(), /must all be set together/);
    process.env.APPS_FC_VSWITCH_ID = "vsw-1";
    process.env.APPS_FC_SECURITY_GROUP_ID = "sg-1";
    assert.deepEqual(readAppsFcVpcConfig(), {
      vpcId: "vpc-1",
      vSwitchIds: ["vsw-1"],
      securityGroupId: "sg-1",
    });
  } finally {
    for (const [k, v] of [
      ["APPS_FC_VPC_ID", prev.vpc],
      ["APPS_FC_VSWITCH_ID", prev.vsw],
      ["APPS_FC_SECURITY_GROUP_ID", prev.sg],
    ] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("accountIdFromRoleArn reads the account out of a RAM role ARN", () => {
  assert.equal(accountIdFromRoleArn("acs:ram::1234567890123456:role/teamclu-oss"), "1234567890123456");
  assert.equal(accountIdFromRoleArn("  acs:ram::123456789:role/x  "), "123456789");
  assert.equal(accountIdFromRoleArn("acs:ram::notanumber:role/x"), null);
  assert.equal(accountIdFromRoleArn("garbage"), null);
  assert.equal(accountIdFromRoleArn(undefined), null);
});

test("fcEndpoint resolves explicit host, then account id, then ROLE_ARN", () => {
  const prev = {
    endpoint: process.env.APPS_FC_ENDPOINT,
    account: process.env.ALIYUN_ACCOUNT_ID,
    role: process.env.ROLE_ARN,
  };
  delete process.env.APPS_FC_ENDPOINT;
  delete process.env.ALIYUN_ACCOUNT_ID;
  delete process.env.ROLE_ARN;
  try {
    // Previously composed the literal host "undefined.<region>.fc.aliyuncs.com".
    assert.throws(() => fcEndpoint(), /APPS_FC_ENDPOINT, ALIYUN_ACCOUNT_ID, or a ROLE_ARN/);

    // Any deployment that can reach OSS already has ROLE_ARN, so app deploys
    // need no new configuration.
    process.env.ROLE_ARN = "acs:ram::1234567890123456:role/teamclu-oss";
    assert.match(fcEndpoint(), /^1234567890123456\..*\.fc\.aliyuncs\.com$/);

    process.env.ALIYUN_ACCOUNT_ID = "999";
    assert.match(fcEndpoint(), /^999\./, "explicit account id beats the ARN");

    process.env.APPS_FC_ENDPOINT = "https://explicit.example";
    assert.equal(fcEndpoint(), "https://explicit.example", "explicit host wins outright");
  } finally {
    for (const [k, v] of [["APPS_FC_ENDPOINT", prev.endpoint], ["ALIYUN_ACCOUNT_ID", prev.account], ["ROLE_ARN", prev.role]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("fcEndpoint accepts the Hangzhou private service endpoint only for Hangzhou", () => {
  const value = process.env.APPS_FC_ENDPOINT;
  const endpoint = "1234567890123456.cn-hangzhou-internal.fc.aliyuncs.com";
  process.env.APPS_FC_ENDPOINT = endpoint;
  try {
    assert.equal(fcEndpoint("cn-hangzhou"), endpoint);
    assert.throws(() => fcEndpoint("cn-shanghai"), /does not match/);
  } finally {
    if (value === undefined) delete process.env.APPS_FC_ENDPOINT;
    else process.env.APPS_FC_ENDPOINT = value;
  }
});

test("fcEndpoint composes the host from the APPS region, not the default one", () => {
  // On self-host REGION labels the MinIO client; the function lives wherever
  // its code bucket is. Composing the host from REGION would aim every FC call
  // at a region that holds no function at all.
  const prev = { region: process.env.REGION, apps: process.env.APPS_REGION, account: process.env.ALIYUN_ACCOUNT_ID, endpoint: process.env.APPS_FC_ENDPOINT };
  delete process.env.APPS_FC_ENDPOINT;
  process.env.ALIYUN_ACCOUNT_ID = "1234567890123456";
  process.env.REGION = "cn-shenzhen";
  try {
    assert.equal(fcEndpoint(), "1234567890123456.cn-shenzhen.fc.aliyuncs.com");
    process.env.APPS_REGION = "cn-hangzhou";
    assert.equal(fcEndpoint(), "1234567890123456.cn-hangzhou.fc.aliyuncs.com");
  } finally {
    for (const [k, v] of [["REGION", prev.region], ["APPS_REGION", prev.apps], ["ALIYUN_ACCOUNT_ID", prev.account], ["APPS_FC_ENDPOINT", prev.endpoint]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("ensureHttpTrigger disables the public URL without requiring urlInternet", async () => {
  const { client } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  const url = await ops.ensureHttpTrigger("tc-app-1");
  assert.deepEqual(url, { internetUrlDisabled: true });
});

test("ensureHttpTrigger allows the methods a browser actually sends", async () => {
  // The trigger refuses anything outside this list with a 403 the app never
  // sees. Leaving OPTIONS out fails every CORS preflight; leaving HEAD out
  // breaks link previews and health checks.
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  await ops.ensureHttpTrigger("tc-app-1");
  const cfg = JSON.parse(calls.find((c) => c[0] === "createTrigger")[2].body.triggerConfig);
  for (const m of ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]) {
    assert.ok(cfg.methods.includes(m), `${m} must be allowed`);
  }
});

test("ensureHttpTrigger repairs an existing trigger's method list", async () => {
  // Triggers made before OPTIONS was allowed keep refusing it: createTrigger is
  // a no-op for them, so a redeploy has to update the config explicitly.
  const conflict = Object.assign(new Error("exists"), { statusCode: 409, code: "TriggerAlreadyExists" });
  const { client, calls } = fakeClient({ createTrigger: async () => { throw conflict; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  await ops.ensureHttpTrigger("tc-app-1");
  const upd = calls.find((c) => c[0] === "updateTrigger");
  assert.ok(upd, "an existing trigger must be updated, not silently left alone");
  assert.ok(JSON.parse(upd[3].body.triggerConfig).methods.includes("OPTIONS"));
});

test("ensureHttpTrigger updates an existing trigger then verifies protection", async () => {
  const conflict = Object.assign(new Error("exists"), { statusCode: 409, code: "TriggerAlreadyExists" });
  const { client } = fakeClient({ createTrigger: async () => { throw conflict; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  const url = await ops.ensureHttpTrigger("tc-app-1");
  assert.deepEqual(url, { internetUrlDisabled: true });
});

for (const operation of ["createTrigger", "updateTrigger", "createCustomDomain", "updateCustomDomain"] as const) {
  test(`${operation} recovers from concurrent FC updates without treating the conflict as AlreadyExists`, async () => {
    let attempts = 0;
    const domain = operation.includes("CustomDomain");
    const create = domain ? "createCustomDomain" : "createTrigger";
    const update = domain ? "updateCustomDomain" : "updateTrigger";
    const { client } = fakeClient({
      ...(operation === update ? { [create]: async () => { throw {
        code: domain ? "CustomDomainAlreadyExists" : "TriggerAlreadyExists", statusCode: 409,
      }; } } : { [update]: async () => { assert.fail("ConcurrentUpdateError is not AlreadyExists"); } }),
      [operation]: async () => {
        attempts++;
        if (attempts === 1) throw { data: { Code: "ConcurrentUpdateError", StatusCode: 409 } };
        return { body: {} };
      },
    });
    const log = mock.method(console, "error", () => {});
    try {
      const ops = makeFcOps(client, OPS_CONFIG);
      if (domain) assert.equal(await ops.ensureCustomDomain("tc-app-1", DOMAIN, TARGET), `http://${DOMAIN}`);
      else assert.deepEqual(await ops.ensureHttpTrigger("tc-app-1"), { internetUrlDisabled: true });
      assert.equal(attempts, 2);
      assert.equal(log.mock.callCount(), 0, "recovered conflicts must not be logged as terminal failures");
    } finally { log.mock.restore(); }
  });
}

test("trigger update can recover after the observed three-second FC settling window", async () => {
  const started = Date.now();
  let attempts = 0;
  const { client } = fakeClient({
    createTrigger: async () => { throw { code: "TriggerAlreadyExists", statusCode: 409 }; },
    updateTrigger: async () => {
      attempts++;
      if (Date.now() - started < 3000) throw { code: "ConcurrentUpdateError", statusCode: 409 };
      return { body: {} };
    },
  });
  assert.deepEqual(await makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), { internetUrlDisabled: true });
  assert.ok(attempts > 1 && attempts <= 6);
});

test("persistent concurrent updates stop after bounded retries and retain the last FC failure", async () => {
  let attempts = 0;
  const { client, calls } = fakeClient({
    createTrigger: async () => { throw { code: "TriggerAlreadyExists", statusCode: 409 }; },
    updateTrigger: async () => {
      attempts++;
      throw { code: "ConcurrentUpdateError", statusCode: 409,
        data: { RequestId: "1-6aec41e2-17a43751-d25cf4c6408a" } };
    },
  });
  const log = mock.method(console, "error", () => {});
  try {
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
      assert.equal(error.code, "origin_security_unavailable");
      assert.deepEqual(error.details, { operation: "updateTrigger", providerCode: "ConcurrentUpdateError",
        providerStatusCode: 409, providerRequestId: "1-6aec41e2-17a43751-d25cf4c6408a" });
      return true;
    });
    assert.equal(attempts, 6);
    assert.ok(!calls.some(call => call[0] === "getTrigger"), "a failed write must not pass verification");
    assert.equal(log.mock.callCount(), 1);
  } finally { log.mock.restore(); }
});

for (const code of ["AccessDenied", "InvalidArgument", "UnknownConflict"]) {
  test(`HTTP 409 ${code} is neither retried nor treated as AlreadyExists`, async () => {
    let attempts = 0;
    const { client, calls } = fakeClient({ createTrigger: async () => { attempts++; throw { code, statusCode: 409 }; } });
    const log = mock.method(console, "error", () => {});
    try {
      await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
        assert.equal(error.operation, "createTrigger");
        return true;
      });
      assert.equal(attempts, 1);
      assert.ok(!calls.some(call => call[0] === "updateTrigger"));
    } finally { log.mock.restore(); }
  });
}

test("ensureHttpTrigger recovers when FC cannot read a newly created trigger yet", async () => {
  const missing = Object.assign(new Error("trigger not found"), { statusCode: 404, code: "TriggerNotFound" });
  const exists = Object.assign(new Error("trigger exists"), { statusCode: 409, code: "TriggerAlreadyExists" });
  let created = false;
  let reads = 0;
  const { client } = fakeClient({
    createTrigger: async () => {
      if (created) throw exists;
      created = true;
      return { body: {} };
    },
    getTrigger: async () => {
      reads++;
      if (reads === 1) throw missing;
      return { body: protectedTrigger() };
    },
  });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  assert.deepEqual(await ops.ensureHttpTrigger("tc-app-1"), { internetUrlDisabled: true });
  assert.equal(reads, 2);
});

test("ensureHttpTrigger recovers when FC initially rejects trigger creation after function creation", async () => {
  const missing = Object.assign(new Error("trigger not found"), { statusCode: 404, code: "TriggerNotFound" });
  let attempts = 0;
  const { client } = fakeClient({
    createTrigger: async () => {
      attempts++;
      if (attempts === 1) throw missing;
      return { body: {} };
    },
  });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  assert.deepEqual(await ops.ensureHttpTrigger("tc-app-1"), { internetUrlDisabled: true });
  assert.equal(attempts, 2);
});

test("ensureHttpTrigger fails after bounded retries when the trigger stays missing", async () => {
  const missing = Object.assign(new Error("trigger not found"), { statusCode: 404, code: "TriggerNotFound" });
  let attempts = 0;
  const { client } = fakeClient({ createTrigger: async () => { attempts++; throw missing; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  await assert.rejects(ops.ensureHttpTrigger("tc-app-1"), /TriggerNotFound/);
  assert.ok(attempts > 1 && attempts <= 5, `expected bounded retry, got ${attempts} attempts`);
});

test("ensureCustomDomain recovers when FC has not recognized the verified HTTP trigger yet", async () => {
  const missing = Object.assign(new Error("trigger not found"), { statusCode: 404, code: "TriggerNotFound" });
  let attempts = 0;
  const { client } = fakeClient({
    createCustomDomain: async () => {
      attempts++;
      if (attempts === 1) throw missing;
      return { body: {} };
    },
  });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  assert.equal(await ops.ensureCustomDomain("tc-app-1", DOMAIN, TARGET), `http://${DOMAIN}`);
  assert.equal(attempts, 2);
});

test("ensureCustomDomain fails after bounded retries when FC never recognizes the trigger", async () => {
  const missing = Object.assign(new Error("trigger not found"), { statusCode: 404, code: "TriggerNotFound" });
  let attempts = 0;
  const { client } = fakeClient({ createCustomDomain: async () => { attempts++; throw missing; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen", originAuth: ORIGIN });
  await assert.rejects(ops.ensureCustomDomain("tc-app-1", DOMAIN, TARGET), /TriggerNotFound/);
  assert.ok(attempts > 1 && attempts <= 5, `expected bounded retry, got ${attempts} attempts`);
});

// --- log delivery -----------------------------------------------------------

const LOGS = { project: "teamclu-apps-1", logstore: "app-logs" };

test("a new function is created with its log config", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: undefined, region: "cn-shenzhen", logs: () => LOGS });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: {} });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.equal(create.logConfig.project, "teamclu-apps-1");
  assert.equal(create.logConfig.logstore, "app-logs");
  // Without this there is no per-request row, and "did the request even arrive"
  // has no answer.
  assert.equal(create.logConfig.enableRequestMetrics, true);
});

test("an existing function gets its log config re-sent on every update", async () => {
  // The nine functions deployed before log delivery existed carry an empty log
  // config. A code-only update would leave them with no logs forever, however
  // many times their owner redeployed — the same trap the Node layer and the
  // VPC config were both fixed for.
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: undefined, region: "cn-shenzhen", logs: () => LOGS });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: {} });
  const update = calls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(update.logConfig.project, "teamclu-apps-1");
  assert.equal(update.logConfig.logstore, "app-logs");
});

test("a deployment with no usable log store deploys without a log config", async () => {
  // Not an empty project/logstore pair: Function Compute rejects a logConfig
  // naming a project that does not exist, which would turn "logs are not set
  // up" into "this app cannot deploy at all".
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: undefined, region: "cn-shenzhen", logs: () => undefined });
  await ops.ensureFunction("tc-app-1", { declaration: NODE_DECL, ossObjectName: "apps/1/code.zip", env: {} });
  const update = calls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(update.logConfig, undefined);
});

// --- Container apps

const CONTAINER = {
  build: { kind: "container" as const, output: ".", dockerfile: "Dockerfile", context: "." },
  start: { port: 5000 },
};

test("a container app runs its own image, with no layer and no code object", async () => {
  // Sending either alongside customContainerConfig is how a Node layer ends up
  // mounted into someone's Python image, and how a function keeps pointing at
  // a code.zip that this deploy never wrote.
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", {
    ossObjectName: "apps/1/code.zip",
    env: { PORT: "5000" },
    declaration: CONTAINER,
    image: "registry.cn-shenzhen.aliyuncs.com/ns/tc-app-1:abc1234",
  });
  const create = calls.find((c) => c[0] === "createFunction")[1].body;
  assert.equal(create.runtime, "custom-container");
  assert.equal(create.customContainerConfig.image, "registry.cn-shenzhen.aliyuncs.com/ns/tc-app-1:abc1234");
  assert.equal(create.customContainerConfig.port, 5000);
  assert.equal(create.customContainerConfig.command, undefined);
  assert.equal(create.customContainerConfig.args, undefined);
  assert.equal(create.layers, undefined);
  assert.equal(create.code, undefined);
  assert.equal(create.customRuntimeConfig, undefined);
});

test("private registry pull options reach FC separately from runtime networking", async () => {
  const { client, calls } = fakeClient();
  const network = { vpcId: "vpc-pull", vSwitchId: "vsw-pull", securityGroupId: "sg-pull" };
  const ops = makeFcOps(client as any, {
    bucket: "b", role: "acs:ram::1:role/fc", region: "cn-hangzhou",
    registryAuth: {
      username: "pull-only", password: "test-pull-password", host: "registry.internal.example.com",
      network, rootCaCertBase64: "dGVzdC1jYQ==",
    },
  });
  await ops.ensureFunction("tc-app-1", {
    declaration: CONTAINER, ossObjectName: "apps/1/code.zip", env: {},
    image: "registry.example.com/apps/tc-app-1:sha",
  });
  const body = calls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(body.customContainerConfig.image, "registry.internal.example.com/apps/tc-app-1:sha");
  assert.equal(body.vpcConfig, undefined);
  assert.deepEqual(body.customContainerConfig.registryConfig.toMap(), {
    authConfig: { userName: "pull-only", password: "test-pull-password" },
    networkConfig: network,
    certConfig: { insecure: false, rootCaCertBase64: "dGVzdC1jYQ==" },
  });
});

test("a redeploy re-sends the image, not just the environment", async () => {
  // Same reason the layer and the start command are re-sent: a function that
  // only got its image at create would keep running the first one forever, and
  // the redeploy a user reaches for would report success and change nothing.
  const { client, calls } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", {
    ossObjectName: "apps/1/code.zip",
    env: {},
    declaration: CONTAINER,
    image: "registry/ns/tc-app-1:second",
  });
  const update = calls.find((c) => c[0] === "updateFunction")[2].body;
  assert.equal(update.runtime, "custom-container");
  assert.equal(update.customContainerConfig.image, "registry/ns/tc-app-1:second");
  assert.equal(update.layers, undefined);
});

test("a container app with a declared health path gets a check that survives a cold pull", async () => {
  const notFound = Object.assign(new Error("not found"), { statusCode: 404, code: "FunctionNotFound" });
  const { client, calls } = fakeClient({ getFunction: async () => { throw notFound; } });
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await ops.ensureFunction("tc-app-1", {
    ossObjectName: "apps/1/code.zip",
    env: {},
    declaration: { ...CONTAINER, start: { ...CONTAINER.start, healthCheckPath: "/api/health" } },
    image: "registry/ns/tc-app-1:abc",
  });
  const cfg = calls.find((c) => c[0] === "createFunction")[1].body.customContainerConfig;
  assert.equal(cfg.healthCheckConfig.httpGetUrl, "/api/health");
  assert.ok(
    cfg.healthCheckConfig.initialDelaySeconds >= 10,
    "a first pull of an emulated-build image is slow",
  );
});

test("a container app cannot be finalized without the image the build pushed", async () => {
  const { client } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await assert.rejects(
    () => ops.ensureFunction("tc-app-1", { ossObjectName: "apps/1/code.zip", env: {}, declaration: CONTAINER }),
    /must be finalized with the image/,
  );
});

test("a declaration is required instead of silently defaulting to node", async () => {
  const { client } = fakeClient();
  const ops = makeFcOps(client as any, { bucket: "b", role: "acs:ram::1:role/fc", region: "cn-shenzhen" });
  await assert.rejects(
    () => ops.ensureFunction("tc-app-1", { ossObjectName: "apps/1/code.zip", env: {} }),
    /declaration \(build\+start\) is required/,
  );
});

for (const existing of [false, true]) {
  test(`trigger ${existing ? 'update' : 'create'} disables internet URL`, async () => {
    const { client, calls } = fakeClient(existing ? { createTrigger: async () => { throw { code: 'TriggerAlreadyExists' }; } } : {});
    const result = await makeFcOps(client, OPS_CONFIG).ensureHttpTrigger('tc-app-1');
    const c = calls.find(c => c[0] === (existing ? 'updateTrigger' : 'createTrigger'));
    assert.equal(JSON.parse(c[existing ? 3 : 2].body.triggerConfig).disableURLInternet, true);
    assert.deepEqual(result, { internetUrlDisabled: true });
  });
  test(`domain ${existing ? 'update' : 'create'} sends HTTP app JWT`, async () => {
    const { client, calls } = fakeClient(existing ? { createCustomDomain: async () => { throw { code: 'CustomDomainAlreadyExists' }; } } : {});
    assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), `http://${DOMAIN}`);
    const c = calls.find(c => c[0] === (existing ? 'updateCustomDomain' : 'createCustomDomain'));
    const body = c[existing ? 2 : 1].body;
    assert.equal(JSON.parse(body.authConfig.authInfo).tokenLookup, 'header:X-Teamclu-Origin-Authorization:Bearer ');
    assert.equal(body.protocol, 'HTTP'); assert.equal(body.certConfig, undefined);
    assert.equal(JSON.parse(body.authConfig.authInfo).claimPassBy, 'header:version:X-Teamclu-Origin-Version');
    assert.equal(body.authConfig.authType, 'jwt'); assert.deepEqual(JSON.parse(body.authConfig.authInfo), JSON.parse(protectedDomain().authConfig.authInfo));
  });
}
for (const value of [false, undefined]) {
  test(`trigger readback rejects disableURLInternet ${value}`, async () => {
    const { client } = fakeClient({ getTrigger: async () => ({ body: { triggerConfig: JSON.stringify({ disableURLInternet: value }) } }) });
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger('tc-app-1'), /disableURLInternet/);
  });
}
const driftCases: Array<[string, (d: any) => void]> = [
  ['protocol', d => { d.protocol = 'HTTP,HTTPS'; }],
  ['protocol', d => { d.protocol = 'HTTPS'; }],
  ['routeConfig', d => { d.routeConfig.routes[0].functionName = 'other-function'; }],
  ['routeConfig', d => { delete d.routeConfig; }],
  ['authConfig.authType', d => { d.authConfig.authType = 'anonymous'; }],
  ['authConfig.JWKS', d => { const a = JSON.parse(d.authConfig.authInfo); a.jwks.keys[0].k = 'secret-wrong-key'; d.authConfig.authInfo = JSON.stringify(a); }],
  ['authConfig.JWKS', d => { const a = JSON.parse(d.authConfig.authInfo); a.jwks.keys.push({ ...a.jwks.keys[0], kid: 'extra' }); d.authConfig.authInfo = JSON.stringify(a); }],
  ['authConfig.TokenLookup', d => { const a = JSON.parse(d.authConfig.authInfo); a.tokenLookup += ',cookie:token'; d.authConfig.authInfo = JSON.stringify(a); }],
  ['authConfig.ClaimPassBy', d => { const a = JSON.parse(d.authConfig.authInfo); a.claimPassBy = 'header:sub:X-Teamclu-User'; d.authConfig.authInfo = JSON.stringify(a); }],
  ['authConfig.authInfo', d => { delete d.authConfig.authInfo; }],
];
for (const [field, change] of driftCases) {
  test(`domain readback rejects drift in ${field}`, async () => {
    const domain = protectedDomain(); change(domain);
    const { client } = fakeClient({ getCustomDomain: async () => ({ body: domain }) });
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), e => String(e).includes(field) && !String(e).includes('secret-wrong'));
  });
}
test('semantic comparison accepts key ordering, header casing and provider defaults', async () => {
  const d = protectedDomain(), a = JSON.parse(d.authConfig.authInfo); a.jwks.keys.reverse();
  d.authConfig.authInfo = JSON.stringify({ tokenLookup: 'header:x-teamclu-origin-authorization:Bearer ', jwks: a.jwks, claimPassBy: 'header:version:x-teamclu-origin-version' });
  const { client } = fakeClient({ getCustomDomain: async () => ({ body: { ...d, createdTime: 'default' } }) });
  assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), `http://${DOMAIN}`);
});
test('rejects second-page anonymous trigger without mutating extra triggers', async () => {
  const { client, calls } = fakeClient({ listTriggers: async (_: string, r: any) => ({ body: r.nextToken ? { triggers: [{ ...protectedTrigger('extra'), triggerConfig: '{"authType":"anonymous","disableURLInternet":false}' }] } : { triggers: [protectedTrigger()], nextToken: 'next' } }) });
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), /extraHttpTriggers/);
  assert.ok(!calls.some(c => c[0] === 'updateTrigger'));
});
test('single-item lists still traverse every page before accepting origin security', async () => {
  const triggerTokens: (string | undefined)[] = [], domainTokens: (string | undefined)[] = [];
  const { client } = fakeClient({
    listTriggers: async (_: string, r: any) => {
      assert.equal(r.limit, 1);
      triggerTokens.push(r.nextToken);
      return { body: r.nextToken ? { triggers: [] } : { triggers: [protectedTrigger()], nextToken: 'trigger-page-2' } };
    },
    listCustomDomains: async (r: any) => {
      assert.equal(r.limit, 1);
      domainTokens.push(r.nextToken);
      return { body: r.nextToken ? { customDomains: [{ domainName: 'other.example.com', routeConfig: { routes: [{ functionName: 'other' }] } }] } : { customDomains: [protectedDomain()], nextToken: 'domain-page-2' } };
    },
  });
  assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), `http://${DOMAIN}`);
  assert.deepEqual(triggerTokens, [undefined, 'trigger-page-2']);
  assert.deepEqual(domainTokens, [undefined, 'domain-page-2']);
});
for (const mode of ['anonymous', 'protected', 'other-app-key', 'identity-mapping', 'extra-mapping']) {
  test(`checks second-page ${mode} alias without mutating unrelated functions`, async () => {
    const alias = protectedDomain('alias.origins.test');
    if (mode === 'anonymous') alias.authConfig.authType = 'anonymous';
    if (mode === 'other-app-key') { const a = JSON.parse(alias.authConfig.authInfo); a.jwks = originJwks(ORIGIN, '11111111-2222-4333-8444-555555555555'); alias.authConfig.authInfo = JSON.stringify(a); }
    if (mode === 'identity-mapping' || mode === 'extra-mapping') {
      const a = JSON.parse(alias.authConfig.authInfo);
      a.claimPassBy = mode === 'identity-mapping' ? 'header:sub:X-Teamclu-User-Id' : `${a.claimPassBy},header:sub:X-Teamclu-User-Id`;
      alias.authConfig.authInfo = JSON.stringify(a);
    }
    const { client, calls } = fakeClient({
      listCustomDomains: async (r: any) => ({ body: r.nextToken ? { customDomains: [alias] } : { customDomains: [protectedDomain(), { domainName: 'other.example.com', routeConfig: { routes: [{ functionName: 'other' }] } }], nextToken: 'next' } }),
      getCustomDomain: async (n: string) => ({ body: n === alias.domainName ? alias : protectedDomain(n) }),
    });
    const run = makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET);
    if (mode === 'protected') assert.equal(await run, `http://${DOMAIN}`); else await assert.rejects(run, /customDomainAliases/);
    assert.equal(calls.filter(c => c[0] === 'createCustomDomain').length, 1); assert.ok(!calls.some(c => c[0] === 'updateCustomDomain'));
  });
}
for (const operation of ['getTrigger', 'getCustomDomain', 'listTriggers', 'listCustomDomains']) {
  test(`${operation} errors are sanitized and read-only status unavailable`, async () => {
    const error = Object.assign(new Error(`secret ${"test-private-secret"}`), { code: 'AccessDenied', request: { key: "test-private-secret" } });
    const { client, calls } = fakeClient({ [operation]: async () => { throw error; } });
    const ops = makeFcOps(client, OPS_CONFIG), summary = await ops.readOriginSecurity('tc-app-1', DOMAIN, TARGET);
    assert.equal(summary.status, 'unavailable'); assert.ok(summary.driftFields.includes(operation)); assert.ok(!JSON.stringify(summary).includes('secret'));
    assert.ok(!calls.some(c => /^(create|update)/.test(c[0])));
    await assert.rejects(ops.ensureCustomDomain('tc-app-1', DOMAIN, TARGET), e => !String(e).includes('secret') && !String(e).includes("test-private-secret"));
  });
}
for (const operation of ['listTriggers', 'listCustomDomains']) {
  test(`${operation} missing list or cyclic page fails closed`, async () => {
    for (const body of [{}, { [operation === 'listTriggers' ? 'triggers' : 'customDomains']: [], nextToken: 'repeat' }]) {
      const { client } = fakeClient({ [operation]: async () => ({ body }) });
      assert.equal((await makeFcOps(client, OPS_CONFIG).readOriginSecurity('tc-app-1', DOMAIN, TARGET)).status, 'unavailable');
    }
  });
}
test('missing routing in domain list fails closed', async () => {
  const { client } = fakeClient({ listCustomDomains: async () => ({ body: { customDomains: [{ domainName: 'unknown.origins.test' }] } }) });
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), /listCustomDomains/);
});
test('missing config blocks entrypoint operations but not function deletion', async () => {
  const { client, calls } = fakeClient({ deleteFunction: async () => { calls.push(['deleteFunction']); } });
  const ops = makeFcOps(client, { ...OPS_CONFIG, originAuth: undefined });
  await assert.rejects(ops.ensureHttpTrigger('tc-app-1'), /originAuth/); await assert.rejects(ops.ensureCustomDomain('tc-app-1', DOMAIN, TARGET), /originAuth/);
  await ops.deleteFunction('tc-app-1'); assert.ok(calls.some(c => c[0] === 'deleteFunction'));
});
for (const auth of ['disabled-anonymous', 'protected-jwt']) {
  test(`rejects non-standard ${auth} HTTP trigger without repairing it`, async () => {
    const extra = protectedTrigger('unexpected');
    if (auth === 'protected-jwt') extra.triggerConfig = JSON.stringify({ disableURLInternet: false, authType: 'jwt', authConfig: protectedDomain().authConfig.authInfo });
    const { client, calls } = fakeClient({ listTriggers: async () => ({ body: { triggers: [protectedTrigger(), extra] } }) });
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', DOMAIN, TARGET), /extraHttpTriggers/);
    assert.ok(!calls.some(c => c[0] === 'updateTrigger'));
  });
}
for (const operation of ['createTrigger', 'updateTrigger', 'createCustomDomain', 'updateCustomDomain']) {
  test(`${operation} management failures cannot expose JWKS or private keys`, async () => {
    const sensitive = originJwks(ORIGIN, TARGET.appId).keys[0].k;
    const bad = Object.assign(new Error(`${sensitive} ${"test-private-secret"}`), { code: 'AccessDenied', data: { request: ORIGIN } });
    const overrides: Record<string, any> = { [operation]: async () => { throw bad; } };
    if (operation.startsWith('update')) overrides[operation.replace('update', 'create')] = async () => { throw { code: 'AlreadyExists' }; };
    const { client } = fakeClient(overrides), ops = makeFcOps(client, OPS_CONFIG);
    const run = operation.includes('Trigger') ? ops.ensureHttpTrigger('tc-app-1') : ops.ensureCustomDomain('tc-app-1', DOMAIN, TARGET);
    await assert.rejects(run, error => String(error).includes('AccessDenied') && !String(error).includes(sensitive) && !String(error).includes("test-private-secret") && !(error as any).data);
  });
}
test('incomplete trigger readback fails closed', async () => {
  const { client } = fakeClient({ getTrigger: async () => ({ body: { httpTrigger: { urlInternet: 'https://unsafe.fcapp.run' } } }) });
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger('tc-app-1'), /disableURLInternet/);
});
test('target domain mismatch fails before mutation', async () => {
  const { client, calls } = fakeClient();
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', 'other.origins.test', TARGET), /domainName/);
  assert.equal(calls.length, 0);
});
test('malformed domain route reports field drift without a raw parser error', async () => {
  const domain: any = protectedDomain(); domain.routeConfig.routes = [null];
  const { client } = fakeClient({ getCustomDomain: async () => ({ body: domain }) });
  const summary = await makeFcOps(client, OPS_CONFIG).readOriginSecurity('tc-app-1', DOMAIN, TARGET);
  assert.equal(summary.status, 'drift'); assert.ok(summary.driftFields.includes('routeConfig'));
});
test('raw ASCII slug deploys on its canonical UUID-suffixed origin host', async () => {
  const { client, calls } = fakeClient();
  const host = 'app-a-76af539e.origins.test';
  assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', host, TARGET), `http://${host}`);
  assert.equal(calls.find(c => c[0] === 'createCustomDomain')[1].body.domainName, host);
});
test('raw Chinese slug deploys on its canonical punycode UUID-suffixed host', async () => {
  const target = { ...TARGET, slug: '测试应用' };
  const host = 'xn---76af539e-fv0r280khztdm1e.origins.test';
  const { client, calls } = fakeClient({ listCustomDomains: async () => ({ body: { customDomains: [protectedDomain(host)] } }) });
  assert.equal(await makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', host, target), `http://${host}`);
  assert.equal(calls.find(c => c[0] === 'createCustomDomain')[1].body.domainName, host);
});
test('slug whose canonical UUID-suffixed label exceeds DNS limit is rejected before mutation', async () => {
  const slug = 'a'.repeat(56), target = { ...TARGET, slug };
  const { client, calls } = fakeClient({ listCustomDomains: async () => ({ body: { customDomains: [] } }) });
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', `${slug}.origins.test`, target), /domainName/);
  assert.equal(calls.length, 0);
});
test('unencodable slug is rejected as a target domain mismatch before mutation', async () => {
  const target = { ...TARGET, slug: '\uD800' }, { client, calls } = fakeClient();
  await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain('tc-app-1', `${target.slug}.origins.test`, target), /domainName/);
  assert.equal(calls.length, 0);
});

for (const mapping of [undefined, '', null, [], 'header:sub:X-Teamclu-Origin-Version', 'header:version:X-Teamclu-User-Id', 'cookie:version:X-Teamclu-Origin-Version', 'header:version:X-Teamclu-Origin-Version,header:sub:X-Teamclu-User-Id', 'header:version:X-Teamclu-Origin-Version,header:version:X-Teamclu-Origin-Version', 'header:version:X-Teamclu-Origin-Version:extra']) {
  test(`rejects noncanonical origin claim mapping ${JSON.stringify(mapping)}`, async () => {
    const d = protectedDomain(), a = JSON.parse(d.authConfig.authInfo);
    a.claimPassBy = mapping; d.authConfig.authInfo = JSON.stringify(a);
    const { client } = fakeClient({ getCustomDomain: async () => ({ body: d }) });
    const result = await makeFcOps(client, OPS_CONFIG).readOriginSecurity('tc-app-1', DOMAIN, TARGET);
    assert.equal(result.status, 'drift');
    assert.ok(result.driftFields.includes('authConfig.ClaimPassBy'));
  });
}

test("code identity verifies exact route, JWT and entrypoints before publishing domain", async () => {
  const target = { ...TARGET, appCode: "a-p35cg2kk6bh3", functionNamingMode: "app_code" as const };
  const host = `${target.appCode}.origins.test`;
  const domain = protectedDomain(host, target.appCode);
  const { client, calls } = fakeClient({ getCustomDomain: async () => ({ body: domain }), listCustomDomains: async () => ({ body: { customDomains: [domain] } }) });
  const ops = makeFcOps(client, OPS_CONFIG);
  assert.equal(await ops.ensureCustomDomain(target.appCode, host, target), `http://${host}`);
  const before = calls.length;
  for (const [name, route] of [["foreign", host], [target.appCode, DOMAIN], [target.appCode, "a-000000000000.origins.test"]]) {
    await assert.rejects(() => ops.ensureCustomDomain(name, route, target));
  }
  assert.equal(calls.length, before);
});


for (const operation of ["createTrigger", "updateTrigger", "getTrigger"] as const) {
  test(`terminal ${operation} failure preserves safe FC diagnostics`, async () => {
    const requestId = "1-6aec24c8-170e05b9-be151e526d3b";
    const providerError = Object.assign(new Error("Bearer private-token; secret JWKS body"), {
      code: "InvalidParameterValue",
      statusCode: 400,
      data: { Code: "InvalidParameterValue", RequestId: requestId, Message: "private-key-material" },
      request: { headers: { Authorization: "private-authorization" } },
    });
    const conflict = Object.assign(new Error("exists"), { statusCode: 409, code: "TriggerAlreadyExists" });
    const { client } = fakeClient({
      ...(operation === "updateTrigger" ? { createTrigger: async () => { throw conflict; } } : {}),
      [operation]: async () => { throw providerError; },
    });
    const log = mock.method(console, "error", () => {});
    try {
      await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
        assert.equal(error.statusCode, 503);
        assert.equal(error.code, "origin_security_unavailable");
        assert.equal(error.operation, operation);
        assert.deepEqual(error.details, {
          operation,
          providerCode: "InvalidParameterValue",
          providerStatusCode: 400,
          providerRequestId: requestId,
        });
        assert.ok(error.message.includes(operation));
        assert.ok(error.message.includes("InvalidParameterValue"));
        assert.ok(error.message.includes(requestId));
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(JSON.stringify(error), /private-|JWKS/);
        return true;
      });
      assert.equal(log.mock.callCount(), 1);
      assert.deepEqual(log.mock.calls[0].arguments, ["[apps-fc] origin operation failed", {
        operation,
        providerCode: "InvalidParameterValue",
        providerStatusCode: 400,
        providerRequestId: requestId,
      }]);
    } finally { log.mock.restore(); }
  });
}

for (const operation of ["createCustomDomain", "updateCustomDomain"] as const) {
  test(`terminal ${operation} failure identifies the individual FC call`, async () => {
    const conflict = Object.assign(new Error("exists"), { statusCode: 409, code: "CustomDomainAlreadyExists" });
    const { client } = fakeClient({
      ...(operation === "updateCustomDomain" ? { createCustomDomain: async () => { throw conflict; } } : {}),
      [operation]: async () => { throw { code: "AccessDenied", statusCode: 403 }; },
    });
    const log = mock.method(console, "error", () => {});
    try {
      await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureCustomDomain("tc-app-1", DOMAIN, TARGET),
        (error: any) => error.operation === operation && error.details.providerStatusCode === 403);
    } finally { log.mock.restore(); }
  });
}

test("FC diagnostics reject malformed metadata and exclude arbitrary error payloads", async () => {
  const { client } = fakeClient({ createTrigger: async () => { throw {
    code: "Bearer secret-token",
    statusCode: "500 private-token",
    requestId: "Bearer secret-token",
    message: "private-key-material",
    data: { RequestId: "private\nkey", headers: { Authorization: "private-authorization" } },
  }; } });
  const log = mock.method(console, "error", () => {});
  try {
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
      assert.deepEqual(error.details, {
        operation: "createTrigger", providerCode: "ProviderError", providerStatusCode: null, providerRequestId: null,
      });
      assert.doesNotMatch(JSON.stringify(error), /secret-token|private|Authorization/);
      return true;
    });
    assert.doesNotMatch(JSON.stringify(log.mock.calls), /secret-token|private|Authorization/);
  } finally { log.mock.restore(); }
});

test("FC diagnostics read nested SDK status and request id without logging recovered conflicts", async () => {
  const conflict = Object.assign(new Error("exists"), { statusCode: 409, code: "TriggerAlreadyExists" });
  const { client } = fakeClient({
    createTrigger: async () => { throw conflict; },
    updateTrigger: async () => { throw { data: { Code: "AccessDenied", statusCode: 403, RequestId: "01A1AA4B-6E7C-5975-AB29-60C585C1550C" } }; },
  });
  const log = mock.method(console, "error", () => {});
  try {
    await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
      assert.equal(error.details.providerCode, "AccessDenied");
      assert.equal(error.details.providerStatusCode, 403);
      assert.equal(error.details.providerRequestId, "01A1AA4B-6E7C-5975-AB29-60C585C1550C");
      return true;
    });
    assert.equal(log.mock.callCount(), 1);
  } finally { log.mock.restore(); }
});


for (const value of ["private_key_material", "aB3dE5gH7jK9mN2pQ4sT6vX8zC1fG3hJ5kL7nP9r"]) {
  test("FC diagnostics reject credential-shaped metadata without known credential prefixes: " + value.length, async () => {
    const { client } = fakeClient({ createTrigger: async () => { throw {
      code: value, statusCode: 403, requestId: value,
    }; } });
    const log = mock.method(console, "error", () => {});
    try {
      await assert.rejects(makeFcOps(client, OPS_CONFIG).ensureHttpTrigger("tc-app-1"), (error: any) => {
        assert.equal(error.details.providerCode, "ProviderError");
        assert.equal(error.details.providerRequestId, null);
        assert.ok(!JSON.stringify(error).includes(value));
        return true;
      });
      assert.ok(!JSON.stringify(log.mock.calls).includes(value));
    } finally { log.mock.restore(); }
  });
}

test("native private origin uses a JWT trigger and returns only its verified HTTPS URL", async () => {
  const endpoint = "https://app-hash.cn-shenzhen-vpc.fcapp.run";
  let triggerConfig: string;
  const { client, calls } = fakeClient({
    listTriggers: async () => {
      if (!triggerConfig) throw Object.assign(new Error("FC list timed out on a function without a trigger"), { code: "RequestTimeoutError" });
      return { body: { triggers: [protectedTrigger()] } };
    },
    listCustomDomains: async () => ({ body: { customDomains: [] } }),
    createTrigger: async (_name: string, request: any) => { triggerConfig = request.body.triggerConfig; },
    getTrigger: async () => ({ body: { triggerConfig, httpTrigger: { urlIntranet: endpoint } } }),
  });
  const ops = makeFcOps(client, OPS_CONFIG);
  assert.equal(await ops.ensurePrivateOrigin("tc-app-1", TARGET), endpoint);
  const config = JSON.parse(triggerConfig!);
  assert.equal(config.authType, "jwt");
  assert.equal(config.disableURLInternet, true);
  assert.equal(config.authConfig.TokenLookup, "header:X-Teamclu-Origin-Authorization:Bearer ");
  assert.deepEqual(config.authConfig.JWKS, originJwks(ORIGIN, TARGET.appId));
  assert.ok(!calls.some(([operation]) => operation === "createCustomDomain" || operation === "getCustomDomain"));
});

test("native private origin refuses the public trigger endpoint or authentication drift", async () => {
  let triggerConfig: string;
  let endpoint = "https://app-hash.cn-shenzhen.fcapp.run";
  const { client } = fakeClient({
    listCustomDomains: async () => ({ body: { customDomains: [] } }),
    createTrigger: async (_name: string, request: any) => { triggerConfig = request.body.triggerConfig; },
    getTrigger: async () => ({ body: { triggerConfig, httpTrigger: { urlIntranet: endpoint } } }),
  });
  const ops = makeFcOps(client, OPS_CONFIG);
  await assert.rejects(ops.ensurePrivateOrigin("tc-app-1", TARGET), /originEndpoint/);
  endpoint = "https://app-hash.cn-shenzhen-vpc.fcapp.run";
  await ops.ensurePrivateOrigin("tc-app-1", TARGET);
  const config = JSON.parse(triggerConfig!);
  config.authType = "anonymous";
  triggerConfig = JSON.stringify(config);
  await assert.rejects(ops.readPrivateOrigin("tc-app-1", TARGET), /authConfig.authType/);
});

test("waitUntilReady polls a pending function until FC reports it Active", async () => {
  const states = [
    { state: "Pending", stateReasonCode: "Creating", stateReason: "pulling image" },
    { state: "Pending" },
    { state: "Active", lastUpdateStatus: "Successful" },
  ];
  const slept: number[] = [];
  const { client, calls } = fakeClient({
    getFunction: async (name: string) => { calls.push(["getFunction", name]); return { body: states.shift() }; },
  });
  const ops = makeFcOps(client as any, OPS_CONFIG);
  const out = await ops.waitUntilReady("tc-app-1", { intervalMs: 5, sleep: async ms => { slept.push(ms); } });
  assert.deepEqual(out, { status: "ready" });
  assert.equal(calls.filter(c => c[0] === "getFunction").length, 3);
  assert.deepEqual(slept, [5, 5]);
});

test("waitUntilReady waits out an update that is still in progress", async () => {
  const states = [{ state: "Active", lastUpdateStatus: "InProgress" }, { state: "Active", lastUpdateStatus: "Successful" }];
  const { client } = fakeClient({ getFunction: async () => ({ body: states.shift() }) });
  const out = await makeFcOps(client as any, OPS_CONFIG).waitUntilReady("tc-app-1", { sleep: async () => {} });
  assert.deepEqual(out, { status: "ready" });
});

test("waitUntilReady throws FC's reason when the function failed to start or update", async () => {
  for (const body of [
    { state: "Failed", stateReasonCode: "ImagePullFailed", stateReason: "manifest unknown" },
    { state: "Active", lastUpdateStatus: "Failed", lastUpdateStatusReasonCode: "ImagePullFailed", lastUpdateStatusReason: "denied" },
  ]) {
    const { client } = fakeClient({ getFunction: async () => ({ body }) });
    await assert.rejects(
      () => makeFcOps(client as any, OPS_CONFIG).waitUntilReady("tc-app-1", { sleep: async () => {} }),
      (e: any) => e.name === "FunctionNotReadyError" && /ImagePullFailed/.test(e.message),
    );
  }
});

test("waitUntilReady gives up quietly when the time runs out, and passes a function with no state", async () => {
  let t = 0;
  const { client } = fakeClient({ getFunction: async () => ({ body: { state: "Pending", stateReason: "slow pull" } }) });
  const out = await makeFcOps(client as any, OPS_CONFIG).waitUntilReady("tc-app-1", {
    timeoutMs: 10, intervalMs: 4, now: () => t, sleep: async ms => { t += ms; },
  });
  assert.deepEqual(out, { status: "timeout", reason: "slow pull" });
  // Older functions / API shapes carry no state at all: nothing to wait for.
  const bare = fakeClient();
  assert.deepEqual(await makeFcOps(bare.client as any, OPS_CONFIG).waitUntilReady("tc-app-1"), { status: "ready" });
});

test("active readiness needs positive state and update status", async () => {
  for (const body of [{}, { state: "Active" }, { lastUpdateStatus: "Successful" }]) {
    const { client } = fakeClient({ getFunction: async () => ({ body }) });
    await assert.rejects(makeFcOps(client, OPS_CONFIG).waitUntilReady("tc-app-1", { requireReportedState: true }),
      /readiness unavailable/);
  }
  const { client } = fakeClient({ getFunction: async () => ({ body: { state: "Active", lastUpdateStatus: "Successful" } }) });
  assert.deepEqual(await makeFcOps(client, OPS_CONFIG).waitUntilReady("tc-app-1", { requireReportedState: true }), { status: "ready" });
});

test("vacancy requires an exact, complete group lookup and never falls back to GetFunction", async () => {
  for (const body of [{ functions: [] }, { functions: [{ functionName: "fn" }] },
    { functions: [], nextToken: "more" }, { functions: [{ functionName: "fn2" }] },
    { functions: null }, { functions: [{}] }, null]) {
    const { client } = fakeClient({
      getFunction: async () => assert.fail("group lookup must not GET"),
      listFunctions: async (req: any) => {
        assert.deepEqual([req.resourceGroupId, req.functionName, req.limit], ["rg-dev", "fn", 1]);
        if (!body) throw { statusCode: 403, code: "AccessDenied" };
        return { body };
      },
    });
    const ops = makeFcOps(client, { ...OPS_CONFIG, resourceGroupId: "rg-dev" });
    if (body && !body.nextToken && body.functions?.length === 0) assert.equal(await ops.functionExists("fn"), false);
    else if (body?.functions?.[0]?.functionName === "fn") assert.equal(await ops.functionExists("fn"), true);
    else await assert.rejects(ops.functionExists("fn"));
  }
});

test("unscoped vacancy requires FunctionNotFound, never generic 404 or access denied", async () => {
  for (const error of [{ statusCode: 404 }, { code: "AccessDenied" }, { code: "FunctionNotFound" }]) {
    const { client } = fakeClient({ getFunction: async () => { throw error; } });
    const check = makeFcOps(client, OPS_CONFIG).functionExists("fn");
    if (error.code === "FunctionNotFound") assert.equal(await check, false);
    else await assert.rejects(check);
  }
});
