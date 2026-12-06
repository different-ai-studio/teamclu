import assert from "node:assert/strict";
import { test } from "node:test";
import SlsClient from "@alicloud/sls20201230";
import { createSlsQuery } from "../src/sls-client.js";

type SdkClient = InstanceType<typeof SlsClient.default>;

const project = "teamclu-dev-logs-1234567890123456";
const rrsaEnv = {
  ALIBABA_CLOUD_ROLE_ARN: "acs:ram::1234567890123456:role/test-ops-mcp",
  ALIBABA_CLOUD_OIDC_PROVIDER_ARN: "acs:ram::1234567890123456:oidc-provider/test-ack",
  ALIBABA_CLOUD_OIDC_TOKEN_FILE: "/var/run/secrets/test-ack/token",
};
const request = {
  query: '__tag__:container_name:"cloud-api"',
  from: 1_798_000_000,
  to: 1_798_000_900,
  limit: 50,
};

test("uses RRSA and sends a bounded newest-first request to the configured project and fixed Hangzhou Logstore", async (t) => {
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async function (
    ..._args: Parameters<SdkClient["execute"]>
  ) {
    return { statusCode: 200, body: { meta: { progress: "Complete", count: 0 }, data: [] } };
  });
  const query = createSlsQuery(project, { ...rrsaEnv, SLS_ENDPOINT: "other.example.test" });

  assert.deepEqual(await query({ ...request, limit: 150 }), { rows: [], complete: true });
  assert.equal(execute.mock.callCount(), 1);
  const sdkCall = execute.mock.calls[0];
  const [params, sdkRequest] = sdkCall.arguments;
  assert.ok(sdkCall.this instanceof SlsClient.default);
  assert.equal(sdkCall.this._endpoint, "cn-hangzhou-intranet.log.aliyuncs.com");
  assert.equal(sdkCall.this._regionId, "cn-hangzhou");
  assert.equal(sdkCall.this._credential.getType(), "oidc_role_arn");
  assert.equal(sdkCall.this._connectTimeout, 2_000);
  assert.equal(sdkCall.this._readTimeout, 5_000);
  assert.equal(params.action, "GetLogsV2");
  assert.equal(params.protocol, "HTTPS");
  assert.equal(params.pathname, "/logstores/application-stdout/logs");
  assert.equal(sdkRequest.hostMap?.project, project);
  assert.deepEqual(sdkRequest.body, {
    from: 1_798_000_000,
    to: 1_798_000_900,
    query: '__tag__:container_name:"cloud-api"',
    line: 4,
    offset: 0,
    reverse: true,
  });
});

test("uses bounded offsets and stops at a short page", async (t) => {
  const pages = [
    [{ content: "0" }, { content: "1" }, { content: "2" }, { content: "3" }],
    [{ content: "4" }, { content: "5" }, { content: "6" }, { content: "7" }],
    [{ content: "8" }],
  ];
  let pageIndex = 0;
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async (
    ..._args: Parameters<SdkClient["execute"]>
  ) => {
    const data = pages[pageIndex++];
    assert.ok(data);
    return { statusCode: 200, body: { meta: { progress: "Complete", count: data.length }, data } };
  });

  assert.deepEqual(await createSlsQuery(project, rrsaEnv)({ ...request, limit: 10 }), {
    rows: pages.flat(),
    complete: true,
  });
  assert.deepEqual(execute.mock.calls.map(({ arguments: [, { body }] }) => [body.offset, body.line]), [
    [0, 4], [4, 4], [8, 2],
  ]);
});

test("does not start another page after an incomplete page", async (t) => {
  const data = [{ content: "new" }, { content: "newer" }, { content: "previous" }, { content: "old" }];
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: { meta: { progress: "Incomplete", count: data.length }, data },
  }));

  assert.deepEqual(await createSlsQuery(project, rrsaEnv)(request), { rows: data, complete: false });
  assert.equal(execute.mock.callCount(), 1);
});

test("returns the rows fetched so far when the page-launch deadline passes", async (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const data = [{ content: "0" }, { content: "1" }, { content: "2" }, { content: "3" }];
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async () => {
    elapsed = 6_000;
    return { statusCode: 200, body: { meta: { progress: "Complete", count: data.length }, data } };
  });

  assert.deepEqual(await createSlsQuery(project, rrsaEnv)(request), { rows: data, complete: false });
  assert.equal(execute.mock.callCount(), 1);
});

test("preserves whole newest rows before hitting the serialized UTF-8 budget", async (t) => {
  const newest = { content: "新".repeat(30_000) };
  const next = { content: "旧".repeat(20_000) };
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: { meta: { progress: "Complete", count: 3 }, data: [newest, next, { content: "tail" }] },
  }));

  const result = await createSlsQuery(project, rrsaEnv)(request);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].content, newest.content);
  assert.equal(result.complete, false);
  assert.ok("truncated" in result && result.truncated === true);
  assert.equal(execute.mock.callCount(), 1);
});

test("omits an oversized first record in its entirety", async (t) => {
  const execute = t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: { meta: { progress: "Complete", count: 1 }, data: [{ content: "0".repeat(129 * 1_024) }] },
  }));

  const result = await createSlsQuery(project, rrsaEnv)(request);
  assert.equal(result.rows.length, 0);
  assert.equal(result.complete, false);
  assert.ok("truncated" in result && result.truncated === true);
  assert.equal(execute.mock.callCount(), 1);
});

test("requires a complete ACK RRSA configuration even when static credentials are available", () => {
  assert.throws(() => createSlsQuery(project, {
    ...rrsaEnv,
    ALIBABA_CLOUD_OIDC_TOKEN_FILE: "  ",
    ALIBABA_CLOUD_ACCESS_KEY_ID: "test-key",
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: "test-secret",
  }), /RRSA requires .*ALIBABA_CLOUD_OIDC_TOKEN_FILE/);
});

test("preserves a partial result and defensively caps the number of returned rows", async (t) => {
  t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: {
      meta: { progress: "Incomplete", count: 2 },
      data: [{ content: "line 1\nline 2", __time__: "1798000025" }, { content: "older" }],
    },
  }));

  assert.deepEqual(await createSlsQuery(project, rrsaEnv)({ ...request, limit: 1 }), {
    rows: [{ content: "line 1\nline 2", __time__: "1798000025" }],
    complete: false,
  });
});

test("reports an empty result without a progress marker as incomplete", async (t) => {
  t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: { meta: { count: 0 }, data: [] },
  }));

  assert.deepEqual(await createSlsQuery(project, rrsaEnv)(request), { rows: [], complete: false });
});

test("rejects malformed log data as an upstream failure", async (t) => {
  t.mock.method(SlsClient.default.prototype, "execute", async () => ({
    statusCode: 200,
    body: { meta: { progress: "Complete", count: 1 } },
  }));

  await assert.rejects(createSlsQuery(project, rrsaEnv)(request), { message: "SLS log query failed" });
});

test("removes SDK errors which could echo log content, the query, or credentials", async (t) => {
  t.mock.method(SlsClient.default.prototype, "execute", async () => {
    throw new Error("sensitive-sdk-error", { cause: request.query });
  });

  await assert.rejects(createSlsQuery(project, rrsaEnv)(request), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "SLS log query failed");
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack ?? "", /sensitive-sdk-error/);
    return true;
  });
});
