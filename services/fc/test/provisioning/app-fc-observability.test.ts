import assert from "node:assert/strict";
import { test } from "node:test";
import { makeAppFcObservabilityReader, parseAppFcQuery } from "../../src/lib/provisioning/app-fc-observability.js";

const fn = "a-inventory";
const instanceID = "c-inventory";
const window = { from: "2026-12-11T09:40:00Z", to: "2026-12-11T09:45:00Z" };
const __time__ = "1796982100";
const requestTopic = `FCRequestMetrics:/${fn}`;

test("correlates an inventory request with same-instance raw telemetry", async () => {
  const request = {
    __topic__: requestTopic, __time__, instanceID, requestId: "req-inventory",
    invocationStartTimestamp: "1796982099001", invokeFunctionStartTimestamp: "1796982099005",
    invokeFunctionLatencyMs: "1123.5", scheduleLatencyMs: "4", durationMs: "1115.7",
    requestURI: "https://app.test/api/inventory?token=secret#secret",
    method: "GET", statusCode: "503", isColdStart: "false",
    hasFunctionError: "true", errorType: "FunctionTimeoutError", clientIP: "127.0.0.1",
  };
  const metric = {
    __topic__: `FCInstanceMetrics:/${fn}`, __time__, hostname: instanceID,
    agePeriodSeconds: "10", cpuPercent: "103.5", memoryUsageMB: "512.5",
    concurrentRequests: "0", rxBytes: "45", txBytes: "15",
  };
  const event = {
    __topic__: `FCInstanceEvents:/${fn}`, __time__, instanceID,
    eventName: "fc:Instance:DestroySuccess", reason: "Idle",
  };
  const rows = [request, { ...request, __topic__: "FCRequestMetrics:/another-app" },
    metric, { ...metric, instanceID: "c-other" }, event];
  const read = makeAppFcObservabilityReader({
    fetchLogPage: async ({ offset, line, topic }) => ({
      complete: true, rows: rows.filter((row) => row.__topic__.startsWith(topic.split(":/")[0])).slice(offset, offset + line),
    }),
  });
  const result = await read(fn, parseAppFcQuery({
    ...window, kind: "invocations", requestId: "req-inventory", statusCode: "503", minExecutionMs: "1000",
  }));
  assert.deepEqual(JSON.parse(JSON.stringify(result.items)), [{
    kind: "invocations", ts: "2026-12-11T09:41:40.000Z", instanceId: instanceID, requestId: "req-inventory",
    startedAt: "2026-12-11T09:41:39.001Z", endedAt: "2026-12-11T09:41:40.128Z",
    endEstimated: true, executionStartedAt: "2026-12-11T09:41:39.005Z", executionMs: 1123.5,
    scheduleMs: 4, durationMs: 1115.7, method: "GET", path: "/api/inventory",
    statusCode: 503, coldStart: false, functionError: true, errorType: "FunctionTimeoutError",
  }]);
  const args = { ...window, instanceId: result.items[0].instanceId };
  const metrics = await read(fn, parseAppFcQuery({ ...args, kind: "instance-metrics" }));
  assert.deepEqual(metrics.items, [{
    kind: "instance-metrics", ts: "2026-12-11T09:41:40.000Z", instanceId: instanceID,
    agePeriodSeconds: 10, cpuPercent: 103.5, memoryUsageMB: 512.5,
    concurrentRequests: 0, rxBytes: 45, txBytes: 15,
  }]);
  const events = await read(fn, parseAppFcQuery({ ...args, kind: "instance-events" }));
  assert.deepEqual(events.items, [{
    kind: "instance-events", ts: "2026-12-11T09:41:40.000Z", instanceId: instanceID,
    eventType: "fc:Instance:DestroySuccess", reason: "Idle",
  }]);
});

test("resumes a bounded scan while filtering across pages and rejects a different cursor scope", async () => {
  const rows = Array.from({ length: 1002 }, (_, index) => ({
    __topic__: requestTopic, __time__, instanceID,
    requestId: String(index), statusCode: index < 1000 ? "200" : "503",
  }));
  const read = makeAppFcObservabilityReader({
    fetchLogPage: async ({ offset, line }) => ({ complete: true, rows: rows.slice(offset, offset + line) }),
  });
  const query = { ...window, kind: "invocations", statusCode: "503", limit: "1" };
  const first = await read(fn, parseAppFcQuery(query));
  assert.deepEqual(first.items, []);
  assert.equal(first.status, "partial");
  assert.equal(first.truncated, true);
  assert.ok(first.nextCursor);
  const nextQuery = parseAppFcQuery({ ...query, cursor: first.nextCursor });
  await assert.rejects(() => read("a-other", nextQuery), { code: "validation_failed" });
  const second = await read(fn, nextQuery);
  assert.equal(second.items[0].kind === "invocations" && second.items[0].requestId, "1000");
  assert.equal(second.truncated, false);
  assert.ok(second.nextCursor);
  const last = await read(fn, parseAppFcQuery({ ...query, cursor: second.nextCursor }));
  assert.equal(last.items[0].kind === "invocations" && last.items[0].requestId, "1001");
  assert.equal(last.nextCursor, null);
});

test("continues after a short, complete SLS page", async () => {
  const read = makeAppFcObservabilityReader({
    fetchLogPage: async ({ offset }) => ({
      complete: true, rows: offset < 200
        ? [{ __topic__: requestTopic, __time__, requestId: String(offset) }] : [],
    }),
  });
  const result = await read(fn, parseAppFcQuery({ ...window, kind: "invocations" }));
  assert.deepEqual(result.items.map((row) => row.kind === "invocations" && row.requestId), ["0", "100"]);
  assert.equal(result.nextCursor, null);
});

test("retries incomplete SLS reads without emitting a stalled cursor or partial raw rows", async () => {
  let calls = 0;
  const read = makeAppFcObservabilityReader({
    async fetchLogPage({ offset }) {
      assert.equal(offset, 0);
      calls++;
      return { complete: false, rows: [{ __topic__: requestTopic, __time__, requestId: "unverified" }] };
    },
  });
  const result = await read(fn, parseAppFcQuery({ ...window, kind: "invocations" }));
  assert.deepEqual(result.items, []);
  assert.equal(result.status, "partial");
  assert.equal(result.truncated, true);
  assert.equal(result.partialReason, "sls_incomplete");
  assert.equal(result.nextCursor, null);
  assert.equal(calls, 2);
});

test("validates the historical window and rejects filters for other topics", () => {
  const metrics = { ...window, kind: "instance-metrics" };
  assert.throws(() => parseAppFcQuery({ ...metrics, from: "2026-02-31T00:00:00Z" }), /valid whole-second/);
  assert.throws(() => parseAppFcQuery({ ...metrics, from: "2026-12-11T09:40:00.500Z" }), /whole-second/);
  assert.throws(() => parseAppFcQuery({ ...metrics, to: "2027-01-01T00:00:00Z" }), /14 days/);
  assert.throws(() => parseAppFcQuery({ ...metrics, requestId: "req-inventory" }), /require kind=invocations/);
  assert.throws(() => parseAppFcQuery({ ...window, kind: "invocations", path: "/report?token=secret" }), /omit query/);
});

test("decodes FC instance event envelopes and continues within a row", async () => {
  const topic = `FCInstanceEvents:/${fn}`;
  const events = JSON.stringify([
    {
      type: "fc:Instance:Creating", time: 1796982099987, message: "Starting an instance",
      children: [{ type: "fc:Instance:PrepareCodeSuccess", time: 1796982100001, children: [] }],
    },
    { type: "fc:Instance:CreateSuccess", time: 1796982100009, children: null },
  ]);
  const rows = [
    { __topic__: topic, __time__, instanceID, events },
    { __topic__: topic, __time__, instanceID, events: "{invalid" },
  ];
  const read = makeAppFcObservabilityReader({
    fetchLogPage: async ({ offset, line }) => ({ complete: true, rows: rows.slice(offset, offset + line) }),
  });
  const query = { ...window, kind: "instance-events", instanceId: instanceID, limit: "1" };
  const page1 = await read(fn, parseAppFcQuery(query));
  assert.deepEqual(page1.items, [{
    kind: "instance-events", instanceId: instanceID, eventType: "fc:Instance:Creating",
    ts: "2026-12-11T09:41:39.987Z", reason: "Starting an instance",
  }]);
  assert.ok(page1.nextCursor);
  const page2 = await read(fn, parseAppFcQuery({ ...query, cursor: page1.nextCursor }));
  assert.deepEqual(page2.items, [{
    kind: "instance-events", instanceId: instanceID, eventType: "fc:Instance:PrepareCodeSuccess",
    ts: "2026-12-11T09:41:40.001Z",
  }]);
  assert.ok(page2.nextCursor);
  const page3 = await read(fn, parseAppFcQuery({ ...query, cursor: page2.nextCursor }));
  assert.deepEqual(page3.items, [{
    kind: "instance-events", instanceId: instanceID, eventType: "fc:Instance:CreateSuccess",
    ts: "2026-12-11T09:41:40.009Z",
  }]);
  assert.equal(page3.nextCursor, null);
  const filtered = await read(fn, parseAppFcQuery({ ...query, eventType: "fc:Instance:CreateSuccess" }));
  assert.deepEqual(filtered.items, page3.items);
});
