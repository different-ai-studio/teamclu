import FcClient, * as fc from "@alicloud/fc20230330";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { resolveAliyunAppPlatform } from "../../src/lib/app-platform/aliyun/index.js";
import type { EnsureFunctionArgs } from "../../src/lib/app-platform/aliyun/fc.js";

function computeOps(t: TestContext, tagEnvironment?: string) {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = {
    APPS_ACCESS_KEY_ID: "test-key",
    APPS_ACCESS_KEY_SECRET: "test-secret",
    APPS_OSS_BUCKET: "test-bucket",
    APPS_REGION: "cn-hangzhou",
    APPS_FC_ENDPOINT: "test.example",
    ...(tagEnvironment === undefined ? {} : { APPS_FC_TAG_ENV: tagEnvironment }),
  };
  const { platform, error } = resolveAliyunAppPlatform();
  assert.ok(platform, error);
  return platform.compute.ops();
}

const deploy = {
  ossObjectName: "apps/id/code.zip",
  env: { APPS_FC_TAG_ENV: "app-controlled", "t-env": "app-controlled" },
  declaration: {
    build: { kind: "node", output: ".output" },
    start: {
      fcRuntime: "custom.debian10",
      command: ["/opt/nodejs20/bin/node"],
      args: ["server/index.mjs"],
      port: 9000,
      layers: ["Nodejs20:3"],
    },
  },
} satisfies EnsureFunctionArgs;

for (const config of ["dev", "prod", "belayo-prod", "staging-apac-2", "a".repeat(128), undefined] as const) {
  test(`new FC functions use server tag config ${config ?? "(unset)"}`, async (t) => {
    const ops = computeOps(t, config);
    const client = FcClient.default.prototype;
    t.mock.method(client, "getFunction", async () => {
      throw { code: "FunctionNotFound", statusCode: 404 };
    });
    const create = t.mock.method(client, "callApi", async (
      params: { action?: string },
      req: { body?: Record<string, unknown> },
    ) => {
      assert.equal(params.action, "CreateFunction");
      assert.deepEqual(req.body?.tags,
        config === undefined ? undefined : [{ Key: "t-env", Value: config }]);
      const appEnv = req.body?.environmentVariables as Record<string, string>;
      assert.equal(appEnv.APPS_FC_TAG_ENV, "app-controlled");
      assert.equal(appEnv["t-env"], "app-controlled");
      return { statusCode: 200, headers: {}, body: {} };
    });

    await ops.ensureFunction("tc-app-prod-looking-slug", deploy);
    assert.equal(create.mock.callCount(), 1);
  });
}

for (const invalid of ["DEV", "", "staging apac", "staging\n", "a".repeat(129)] as const) {
  test(`FC deployment rejects invalid tag config ${JSON.stringify(invalid)} before any FC call`, async (t) => {
    const ops = computeOps(t, invalid);
    const get = t.mock.method(FcClient.default.prototype, "getFunction", async () => {
      throw { code: "FunctionNotFound", statusCode: 404 };
    });
    const create = t.mock.method(FcClient.default.prototype, "createFunctionWithOptions", async () => {});

    await assert.rejects(ops.ensureFunction("tc-app-1", deploy), /APPS_FC_TAG_ENV.*environment name/);
    assert.equal(get.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  });
}

for (const [config, previousTag] of [
  ["dev", "dev"],
  ["prod", "prod"],
  ["belayo-prod", "belayo-prod"],
  ["prod", undefined],
] as const) {
  test(`FC redeploy in ${config} preserves tags with t-env ${previousTag ?? "(unset)"}`, async (t) => {
    const ops = computeOps(t, config);
    const client = FcClient.default.prototype;
    const existing = [
      { key: "owner", value: "ops" },
      ...(previousTag ? [{ key: "t-env", value: previousTag }] : []),
    ];
    t.mock.method(client, "getFunction", async () => ({ body: { tags: existing } }));
    const create = t.mock.method(client, "createFunctionWithOptions", async () => {});
    const update = t.mock.method(client, "updateFunctionWithOptions", async (name: string, req: fc.UpdateFunctionRequest) => {
      assert.equal(name, "tc-app-1");
      assert.ok(req.body);
      assert.equal("tags" in req.body, false);
    });

    await ops.ensureFunction("tc-app-1", deploy);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 0);
  });
}
