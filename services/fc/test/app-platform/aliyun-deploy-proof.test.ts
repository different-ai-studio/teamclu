import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { isZipArtifact } from "../../src/lib/app-environments/archive-evidence.js";
import { S3Client } from "@aws-sdk/client-s3";
import { makeFcOps, type EnsureFunctionArgs } from "../../src/lib/app-platform/aliyun/fc.js";
import { readOssArchiveChecksum } from "../../src/lib/app-platform/aliyun/oss.js";
import { ORIGIN_CONFIG } from "../fixtures/apps-origin-auth/config.js";

const functionName = "a-stage-one-receipt";
const functionId = "provider-fc-id";
const checksum = "18446744073709551615";
const args: EnsureFunctionArgs = {
  ossObjectName: "apps/app-id/deploys/attempt-id/code.zip",
  env: { TEAMCLU_INTERNAL_API_USERNAME: "fixture-caller" },
  declaration: {
    build: { kind: "node", output: ".output" },
    start: {
      fcRuntime: "custom.debian10", command: ["/opt/nodejs20/bin/node"], args: ["server/index.mjs"],
      port: 9000, layers: ["Nodejs20:3"],
    },
  },
  verifyDeployment: true,
};

function fixture(options: { existing?: boolean; acknowledged?: boolean } = {}) {
  const fixture = {
    calls: [] as string[],
    written: undefined as any,
    writeChecksum: checksum,
    writeFunctionId: functionId,
    writeError: undefined as Error | undefined,
    writeOverride: {} as Record<string, unknown>,
    ossChecksum: checksum as string | undefined,
    ossError: undefined as Error | undefined,
    override: {} as Record<string, unknown>,
    blockRead: false,
    abortBeforeWrite: undefined as (() => void) | undefined,
    readRuntime: undefined as { connectTimeout: number; readTimeout: number; autoretry: boolean } | undefined,
  };
  async function readFunction() {
    if (!fixture.written) {
      fixture.abortBeforeWrite?.();
      if (options.existing) return { body: { functionName } };
      throw { statusCode: 404 };
    }
    fixture.calls.push("read-config");
    if (fixture.blockRead) await new Promise(() => {});
    return { body: {
      ...fixture.written, functionName, functionId, codeChecksum: checksum,
      state: null, lastUpdateStatus: null,
      layers: fixture.written.layers?.map((arn: string) => ({ arn })),
      ...fixture.override,
    } };
  }
  function recordWrite(request: any, method: string) {
    fixture.calls.push(method);
    fixture.written = request.body;
    if (fixture.writeError) throw fixture.writeError;
    if (options.acknowledged !== false) {
      return { body: {
        functionName, functionId: fixture.writeFunctionId, codeChecksum: fixture.writeChecksum, ...fixture.writeOverride,
      } };
    }
  }
  const ops = makeFcOps({
    getFunction: readFunction,
    async getFunctionWithOptions(_name: string, _request: object, _headers: object, runtime: typeof fixture.readRuntime) {
      fixture.readRuntime = runtime;
      return readFunction();
    },
    createFunctionWithOptions: (request: any) => recordWrite(request, "create"),
    updateFunctionWithOptions: (_name: string, request: any) => recordWrite(request, "update"),
  }, {
    bucket: "stage-one", role: "app-role", region: "cn-hangzhou",
    async readArchiveChecksum(key) {
      assert.equal(key, args.ossObjectName);
      fixture.calls.push("head-zip");
      if (fixture.ossError) throw fixture.ossError;
      return fixture.ossChecksum;
    },
  });
  return { ...ops, fixture };
}

for (const existing of [false, true]) {
  test(`ZIP ${existing ? "update" : "create"} receipt uses acknowledged CRC64 when FC status is null`, async () => {
    const { ensureFunction, updateFunctionCode, fixture: result } = fixture({ existing });
    const verify = await ensureFunction.call({ updateFunctionCode }, functionName, args);
    assert.ok(verify);
    const ready = await verify(true);
    assert.deepEqual(await verify(false), ready);
    assert.deepEqual(ready, {
      functionId, deployMarker: result.written.environmentVariables.TEAMCLU_DEPLOY_MARKER,
      artifactKind: "fc-zip-checksum", artifactIdentity: checksum,
    });
    assert.equal(result.written.code.ossObjectName, args.ossObjectName);
    assert.equal(result.written.code.checksum, checksum);
    assert.deepEqual(result.calls, ["head-zip", existing ? "update" : "create", "read-config", "read-config"]);
  });
}

test("ZIP receipt requires all three checksum records and the acknowledged function ID", async () => {
  for (const mismatch of ["acknowledged-crc", "acknowledged-id", "function-crc", "oss-crc", "out-of-range-crc"]) {
    const { ensureFunction, fixture: result } = fixture();
    if (mismatch === "acknowledged-crc") result.writeChecksum = "1";
    if (mismatch === "acknowledged-id") result.writeFunctionId = "other-provider-id";
    if (mismatch === "function-crc") result.override.codeChecksum = "1";
    if (mismatch === "oss-crc") result.ossChecksum = "1";
    if (mismatch === "out-of-range-crc") result.writeChecksum = "18446744073709551616";
    await assert.rejects(async () => {
      const verify = await ensureFunction(functionName, args);
      assert.ok(verify);
      await verify(false);
    }, /readback mismatch|checksum mismatch/, mismatch);
  }
});

test("missing, invalid or failed OSS checksum read cannot send a function write", async () => {
  for (const value of [undefined, "not-a-checksum", "18446744073709551616", new Error("private OSS response")]) {
    const { ensureFunction, fixture: result } = fixture();
    if (value instanceof Error) result.ossError = value;
    else result.ossChecksum = value;
    await assert.rejects(ensureFunction(functionName, args), {
      code: "ArchiveChecksumUnavailable",
      message: "App archive checksum unavailable before Function Compute write",
    });
    assert.deepEqual(result.calls, ["head-zip"]);
  }
});

test("legacy ZIP writes use the checksum of the bytes verified before migrations", async () => {
  const request = { ...args, verifyDeployment: false, verifiedStagingChecksum: checksum };
  const changed = fixture();
  changed.fixture.ossChecksum = "1";
  await assert.rejects(changed.ensureFunction(functionName, request), { code: "ArchiveChecksumUnavailable" });
  assert.deepEqual(changed.fixture.calls, ["head-zip"]);

  const valid = fixture();
  await valid.ensureFunction(functionName, request);
  assert.deepEqual(valid.fixture.calls, ["head-zip", "create"]);
  assert.equal(valid.fixture.written.code.checksum, checksum);
});

test("Alibaba S3-compatible HEAD middleware extracts only the raw OSS CRC64 response header", async () => {
  const headers: Record<string, string> = {
    "x-oss-hash-crc64ecma": checksum, "x-amz-meta-x-oss-hash-crc64ecma": "0",
  };
  let requests = 0;
  const controller = new AbortController();
  const s3 = new S3Client({
    endpoint: "https://oss.example.test", forcePathStyle: true, region: "cn-hangzhou", maxAttempts: 1,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: {
      async handle(request, options) {
        requests++;
        assert.equal(request.method, "HEAD");
        assert.equal(request.path, `/archive-bucket/${args.ossObjectName}`);
        assert.equal(options?.abortSignal, controller.signal);
        return { response: { statusCode: 200, headers } };
      },
    },
  });
  try {
    assert.equal(await readOssArchiveChecksum(s3, "archive-bucket", args.ossObjectName, controller.signal), checksum);
    const physical = { versionId: "recovered-1", size: 1024 };
    const scoped = () => readOssArchiveChecksum(s3, "archive-bucket", args.ossObjectName, controller.signal, physical);
    headers["x-oss-version-id"] = "recovered-1";
    headers["content-length"] = "1024";
    assert.equal(await scoped(), checksum);
    headers["x-oss-version-id"] = "recovered-2";
    assert.equal(await scoped(), undefined);
    headers["x-oss-version-id"] = "recovered-1";
    headers["content-length"] = "2048";
    assert.equal(await scoped(), undefined);
    delete headers["x-oss-hash-crc64ecma"];
    assert.equal(await readOssArchiveChecksum(s3, "archive-bucket", args.ossObjectName, controller.signal), undefined);
    assert.equal(requests, 5);
  } finally {
    s3.destroy();
  }
});

test("ZIP does not infer readiness from null without a write acknowledgement", async () => {
  const { ensureFunction, fixture: result } = fixture({ acknowledged: false });
  const verify = await ensureFunction(functionName, args);
  assert.ok(verify);
  await assert.rejects(verify(false), /readback mismatch/);
  result.override = { state: "Active", lastUpdateStatus: "Successful" };
  assert.equal((await verify(false)).artifactIdentity, checksum);
});

test("ZIP keeps strict readiness after a write was reconciled from a timeout", async () => {
  const { ensureFunction, fixture: result } = fixture();
  result.writeError = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  result.override = { state: "Active", lastUpdateStatus: "Successful" };
  const verify = await ensureFunction(functionName, args);
  assert.ok(verify);
  result.override.lastUpdateStatus = null;
  await assert.rejects(verify(false), /readback mismatch/);
});

test("reconciling an ambiguous ZIP write rejects a different FC checksum even with positive status", async () => {
  const { ensureFunction, fixture: result } = fixture();
  result.writeError = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  result.override = { state: "Active", lastUpdateStatus: "Successful", codeChecksum: "1" };
  await assert.rejects(ensureFunction(functionName, args), { code: "ETIMEDOUT" });
  assert.deepEqual(result.calls, ["head-zip", "create", "read-config", "read-config", "read-config", "read-config"]);
});

test("ZIP fallback rejects explicit non-ready values on either status field", async () => {
  for (const override of [
    { state: "Pending" }, { state: "Failed" }, { state: "Unknown" },
    { lastUpdateStatus: "InProgress" }, { lastUpdateStatus: "Failed" }, { lastUpdateStatus: "" },
  ]) {
    const { ensureFunction, fixture: result } = fixture();
    result.override = override;
    const verify = await ensureFunction(functionName, args);
    assert.ok(verify);
    await assert.rejects(verify(false), /readback mismatch/);
  }
});

test("ZIP does not use a failed write acknowledgement as proof", async () => {
  for (const writeOverride of [{ state: "Failed" }, { lastUpdateStatus: "Failed" }]) {
    const { ensureFunction, fixture: result } = fixture();
    result.writeOverride = writeOverride;
    await assert.rejects(ensureFunction(functionName, args), /write acknowledgement failed/);
  }
});

test("ZIP requires explicit positive readback after a non-ready write acknowledgement", async () => {
  for (const writeOverride of [{ state: "Pending" }, { lastUpdateStatus: "InProgress" }, { state: "Unknown" }]) {
    const { ensureFunction, fixture: result } = fixture();
    result.writeOverride = writeOverride;
    const verify = await ensureFunction(functionName, args);
    assert.ok(verify);
    await assert.rejects(verify(false), /readback mismatch/);
    result.override = { state: "Active", lastUpdateStatus: "Successful" };
    assert.equal((await verify(false)).artifactIdentity, checksum);
  }
});

test("ZIP matches null layers only when no layers were configured", async () => {
  for (const layers of [[], ["Nodejs20:3"]]) {
    const { ensureFunction, fixture: result } = fixture();
    result.override.layers = null;
    assert.ok(args.declaration);
    const verify = await ensureFunction(functionName, {
      ...args,
      declaration: { ...args.declaration, start: { ...args.declaration.start, layers } },
    });
    assert.ok(verify);
    if (layers.length) await assert.rejects(verify(false), /readback mismatch/);
    else assert.equal((await verify(false)).artifactIdentity, checksum);
  }
});

test("ZIP fallback rechecks this attempt's marker and environment after origin proof", async () => {
  for (const drift of ["marker", "credentials", "surplus"]) {
    const { ensureFunction, fixture: result } = fixture();
    const verify = await ensureFunction(functionName, args);
    assert.ok(verify);
    await verify(true);
    const env = { ...result.written.environmentVariables };
    if (drift === "marker") env.TEAMCLU_DEPLOY_MARKER = "f".repeat(32);
    if (drift === "credentials") env.TEAMCLU_INTERNAL_API_USERNAME = "other";
    if (drift === "surplus") env.TEAMCLU_INTERNAL_API_JWKS = "stale";
    result.override.environmentVariables = env;
    await assert.rejects(verify(false), /readback mismatch/);
  }
});

test("container status remains strict even when its write response has a CRC64", async () => {
  const { ensureFunction, fixture: result } = fixture();
  const image = `registry.test/app@sha256:${"e".repeat(64)}`;
  const verify = await ensureFunction(functionName, {
    ...args, image,
    declaration: { build: { kind: "container", output: ".", context: ".", dockerfile: "Dockerfile" }, start: { port: 9000 } },
  });
  assert.ok(verify);
  result.override.customContainerConfig = { ...result.written.customContainerConfig, resolvedImageUri: image };
  await assert.rejects(verify(false), /readback mismatch/);
  assert.ok(!result.calls.includes("head-zip"));
});

test("scoped FC read uses bounded SDK options and aborts without further readback", async () => {
  const { ensureFunction, fixture: result } = fixture();
  const controller = new AbortController();
  const verify = await ensureFunction(functionName, { ...args, verificationSignal: controller.signal });
  assert.ok(verify);
  result.blockRead = true;
  const ready = verify(true);
  await Promise.resolve();
  controller.abort(new Error("provider details must stay private"));
  await assert.rejects(ready, { code: "FunctionReadbackTimeout", message: "Function deployment readback timed out" });
  assert.deepEqual(result.calls, ["head-zip", "create", "read-config"]);
  assert.ok(result.readRuntime && result.readRuntime.readTimeout <= 8_000);
  assert.equal(result.readRuntime.autoretry, false);
});

test("scoped FC does not send a write after cancellation during existence check", async () => {
  const { ensureFunction, fixture: result } = fixture();
  const controller = new AbortController();
  result.abortBeforeWrite = () => controller.abort();
  await assert.rejects(ensureFunction(functionName, { ...args, verificationSignal: controller.signal }), { code: "FunctionReadbackTimeout" });
  assert.deepEqual(result.calls, []);
});

test("scoped FC does not update an existing trigger after cancellation", async () => {
  const controller = new AbortController();
  let updates = 0;
  const { ensureHttpTrigger } = makeFcOps({
    async createTrigger() {
      controller.abort();
      throw { code: "TriggerAlreadyExists" };
    },
    async updateTrigger() { updates++; },
  }, { bucket: "stage-one", role: "app-role", region: "cn-hangzhou", originAuth: ORIGIN_CONFIG });
  await assert.rejects(ensureHttpTrigger(functionName, controller.signal), { code: "FunctionReadbackTimeout" });
  assert.equal(updates, 0);
});

test("scoped FC does not write scaling config after cancellation during the read", async () => {
  const controller = new AbortController();
  let writes = 0;
  const { setMinInstances } = makeFcOps({
    async getScalingConfig() {
      controller.abort();
      return { body: { minInstances: 0 } };
    },
    async putScalingConfig() { writes++; },
  }, { bucket: "stage-one", role: "app-role", region: "cn-hangzhou" });
  await assert.rejects(setMinInstances(functionName, 1, controller.signal), { code: "FunctionReadbackTimeout" });
  assert.equal(writes, 0);
});

test("scoped trigger and custom domain writes preserve an ambiguous transport outcome", async () => {
  const appCode = "a-p35cg2kk6bh3";
  const target = { appId: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "proof", functionNamingMode: "app_code" as const, appCode };
  for (const resource of ["trigger", "domain"]) {
    for (const existing of [false, true]) {
      const calls: string[] = [];
      const create = async () => {
        calls.push("create");
        if (existing) throw { code: resource === "trigger" ? "TriggerAlreadyExists" : "CustomDomainAlreadyExists" };
        throw Object.assign(new Error("private request contents"), { code: "ECONNRESET" });
      };
      const update = async () => {
        calls.push("update");
        throw Object.assign(new Error("private request contents"), { code: "SDK.TimeoutError" });
      };
      const ops = makeFcOps({
        createTrigger: create, updateTrigger: update, createCustomDomain: create, updateCustomDomain: update,
      }, { bucket: "stage-one", role: "app-role", region: "cn-hangzhou", originAuth: ORIGIN_CONFIG });
      const { signal } = new AbortController();
      const write = resource === "trigger"
        ? ops.ensureHttpTrigger(appCode, signal)
        : ops.ensureCustomDomain(appCode, `${appCode}.origins.test`, target, signal);
      await assert.rejects(write, {
        code: "stage_one_deploy_outcome_unknown", statusCode: 503, providerOutcomeUnknown: true,
        message: "Function origin update could not be confirmed",
      });
      assert.deepEqual(calls, existing ? ["create", "update"] : ["create"]);
    }
  }
});

test("sealed archive accepts only exact immutable evidence and a canonical release path", () => {
  const locator = `oss://stage-one/app-releases/${randomUUID()}/${randomUUID()}/${"b".repeat(64)}/code.zip`;
  const evidence = { kind: "zip", locator, digest: "sha256:" + "a".repeat(64), versionId: "v1+/=.", size: 5, crc64: checksum };
  assert.ok(isZipArtifact(evidence));
  for (const change of [
    { locator: locator.replace("stage-one", "stage.one") }, { locator: locator.replace("stage-one", "ab") },
    { extra: "untrusted" }, { kind: "container" }, { locator: locator + "?query" },
    { locator: locator.replace("code.zip", "../code.zip") }, { digest: "SHA256:" + "a".repeat(64) },
    { size: 0 }, { size: 1.5 }, { size: Number.MAX_SAFE_INTEGER + 1 },
    { crc64: "18446744073709551616" }, { crc64: "00" }, { crc64: 123 },
    ...["", "null", "v 1", "v\n", "v".repeat(1025)].map(versionId => ({ versionId })),
  ]) assert.equal(isZipArtifact({ ...evidence, ...change }), false);
});
