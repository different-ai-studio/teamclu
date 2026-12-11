import assert from "node:assert/strict";
import { test } from "node:test";
import { registerApps } from "../src/lib/routes/apps.js";
import { parseRdsWindow, readRdsEvidence, resolveRdsCredentials } from "../src/lib/app-platform/aliyun/rds-diagnostics.js";

const window = { from: "2026-12-11T09:00:00Z", to: "2026-12-11T10:00:00Z" };
const target = { database: "tc_org_a", role: "app_1", instanceId: "pgm-example", host: "db.example.com" };

test("RDS diagnostics bounds provider windows", () => {
  assert.deepEqual(parseRdsWindow(window), window);
  assert.throws(() => parseRdsWindow({ ...window, to: "2026-12-12T10:00:00Z" }), /window/);
  assert.throws(() => parseRdsWindow({ ...window, from: "2026-02-31T09:00:00Z" }), /UTC/);
});

test("shared RCU uses catalog units and SQL samples require both app identities", async () => {
  const calls: string[] = [];
  const own = { DBName: "tc_org_a", AccountName: "app_1", QueryStartTime: "2026-12-11 09:00:00", SqlId: "sample", Psql: "select ?", SQLText: "select 1", QueryTimeSeconds: 2 };
  const error = { Database: "tc_org_a", User: "app_1", CreateTime: window.from, ErrorInfo: "canceling statement due to statement timeout\nprivate" };
  const read = await readRdsEvidence(target, window, async (action, params) => {
    calls.push(action);
    switch (action) {
      case "DescribeDBInstanceAttribute":
        return { Items: { DBInstanceAttribute: [{ DBInstanceId: "pgm-example", Engine: "PostgreSQL", ConnectionString: "db.example.com", ServerlessConfig: { ScaleMin: 0.5, ScaleMax: 2 } }] } };
      case "DescribeDBInstancePerformance":
        return { PerformanceKeys: { PerformanceKey: [{ Key: "db.rcu.rcu_by_cpu.avg", Unit: "%", Values: { PerformanceValue: [
          { Value: "0.5", Date: window.from }, { Value: "1", Date: "2026-12-11T09:00:05Z" },
        ] } }] } };
      case "DescribeSlowLogRecords":
        assert.equal(params["Filters.1.Value"], "tc_org_a");
        return { Code: "200", Data: { TotalRecords: 4, Logs: [own, { ...own, AccountName: "" }, { ...own, DBName: "other", SQLText: "private" }, { ...own, AccountName: "app_2", SQLText: "private" }] } };
      case "DescribeErrorLogs":
        return { TotalRecordCount: 2, Items: { ErrorLog: [error, { ...error, User: "app_2" }] } };
      default:
        assert.fail(action);
    }
  });
  assert.equal(calls.length, 4);
  assert.equal(read.metrics.scope, "shared_rds_instance");
  const actual = read.metrics.series.find(series => series.name === "actual_rcu")!;
  assert.equal(actual.unit, "RCU");
  assert.equal(actual.granularitySeconds, 5);
  assert.equal(read.capacity.max, 2);
  assert.deepEqual(read.slow.samples.map(row => row.sql), ["select 1"]);
  assert.deepEqual(read.errors.items, [{ at: window.from, reason: "statement_timeout" }]);
  assert.ok(!JSON.stringify(read).includes("private"));
});

test("mismatched instance endpoint stops the provider before any log read", async () => {
  const calls: string[] = [];
  await assert.rejects(readRdsEvidence(target, window, async action => {
    calls.push(action);
    return { Items: { DBInstanceAttribute: [{ DBInstanceId: "pgm-example", Engine: "PostgreSQL", ConnectionString: "wrong.example.com" }] } };
  }), /match/);
  assert.deepEqual(calls, ["DescribeDBInstanceAttribute"]);
});

test("RDS routes use bearer auth and disable caching for diagnostic payloads", async () => {
  const handlers = new Map<string, { options: any; handle: any }>();
  const router = Object.fromEntries(["get", "post", "patch", "put", "delete"].map(method => [
    method, (path: string, options: any, handle: any) => handlers.set(`${method} ${path}`, { options, handle }),
  ]));
  registerApps(router);
  const get = handlers.get("get /v1/apps/:appId/diagnostics/rds")!;
  const post = handlers.get("post /v1/apps/:appId/diagnostics/rds/explain")!;
  for (const route of [get, post]) assert.deepEqual(route.options, { noStore: true });

  const ctx = { params: { appId: "app%2Did" }, query: new URLSearchParams(window), json: { table: "banana_cache" } };
  const getResponse = await get.handle({
    ...ctx, repository: { getAppRdsDiagnostics: async (id: string, input: unknown) => ({ id, input }) },
  });
  assert.deepEqual(getResponse.body, { id: "app-id", input: window });
  await assert.rejects(post.handle({
    ...ctx, repository: { explainAppRdsQuery: async () => null },
  }), (error: any) => error.statusCode === 404);
});

test("RDS diagnostics use the opt-in App RRSA profile or a complete dedicated key pair", () => {
  const rrsa = {
    APPS_ALIYUN_CREDENTIAL_MODE: "rrsa",
    APPS_REGION: "cn-hangzhou",
    APPS_OSS_BUCKET: "test-bucket",
    ALIBABA_CLOUD_ROLE_ARN: "acs:ram::123:role/test",
    ALIBABA_CLOUD_OIDC_PROVIDER_ARN: "acs:ram::123:oidc-provider/test",
    ALIBABA_CLOUD_OIDC_TOKEN_FILE: "/tmp/example-oidc-token",
  };
  assert.deepEqual(Object.keys(resolveRdsCredentials(rrsa) ?? {}), ["credential"]);
  assert.equal(resolveRdsCredentials({ ...rrsa, APPS_RDS_ACCESS_KEY_ID: "incomplete" }), null);
  assert.equal(resolveRdsCredentials({ APPS_ACCESS_KEY_ID: "unrelated", APPS_ACCESS_KEY_SECRET: "unrelated" }), null);
  assert.deepEqual(resolveRdsCredentials({ APPS_RDS_ACCESS_KEY_ID: "fixture", APPS_RDS_ACCESS_KEY_SECRET: "fixture-secret" }), {
    accessKeyId: "fixture",
    accessKeySecret: "fixture-secret",
  });
});
