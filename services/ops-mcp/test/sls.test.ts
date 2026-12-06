import assert from 'node:assert/strict';
import test from 'node:test';
import { createSlsTool } from '../src/sls.js';

const now = Date.parse('2026-12-01T12:00:00Z');
const row = {
  __time__: String(now / 1000 - 300),
  '__tag__:_namespace_': 'teamclu-prod',
  '__tag__:_container_name_': 'cloud-api',
  '__tag__:_pod_name_': 'cloud-api-abc-12345',
  _source_: 'stderr',
  content: 'original log message',
};

test('queries a fixed service, searches indexed content and returns original log data', async () => {
  const tool = createSlsTool(async (request) => {
    assert.deepEqual(request, {
      from: now / 1000 - 900, to: now / 1000, limit: 50,
      query: '__tag__:_namespace_: "teamclu-prod" and __tag__:_container_name_: "cloud-api" and content: "retry or timeout"',
    });
    return { rows: [row], complete: true };
  }, () => now);
  const result = await tool.call({ service: 'cloud-api', search: 'retry or timeout' });
  assert.deepEqual(result.structuredContent, {
    service: 'cloud-api', complete: true, logs: [{ time: new Date(Number(row.__time__) * 1000).toISOString(),
      pod: row['__tag__:_pod_name_'], container: 'cloud-api', stream: 'stderr', message: row.content }],
  });
  assert.equal(tool.role, 'prod_ops');
});

test('rejects sources, unsupported search syntax and unbounded queries before calling SLS', async () => {
  const tool = createSlsTool(async () => assert.fail('invalid input reached SLS'), () => now);
  for (const args of [
    {}, { service: 'app-logs' }, { service: 'cloud-api', project: 'another-project' },
    { service: 'cloud-api', search: 'x | SELECT *' },
    { service: 'cloud-api', limit: 101 }, { service: 'cloud-api', search: '  ' },
    { service: 'cloud-api', from: '2026-11-27T12:00:00Z' }, { service: 'cloud-api', to: '2026-12-01T12:01:00Z' },
    { service: 'cloud-api', from: '2026-12-01T12:00:00Z' }, { service: 'cloud-api', from: '2026-02-31T12:00:00Z' },
  ]) await assert.rejects(async () => tool.call(args), /invalid_arguments/);
});

test('dev SLS fixes the namespace and rejects target overrides and production rows', async () => {
  let calls = 0;
  const devRow = { ...row, '__tag__:_namespace_': 'teamclu-dev' };
  const tool = createSlsTool(async ({ query }) => {
    assert.equal(query, '__tag__:_namespace_: "teamclu-dev" and __tag__:_container_name_: "cloud-api"');
    return { rows: [calls++ === 0 ? devRow : row], complete: true };
  }, () => now, 'teamclu-dev');
  assert.match(tool.definition.description ?? '', /Hangzhou dev/);
  for (const target of [
    { project: 'teamclu-prod-logs-1664167993086068' },
    { logstore: 'app-fc-stdout' },
    { namespace: 'teamclu-prod' },
  ]) await assert.rejects(async () => tool.call({ service: 'cloud-api', ...target }), /invalid_arguments/);
  assert.equal(calls, 0);
  assert.equal((await tool.call({ service: 'cloud-api' })).structuredContent?.complete, true);
  await assert.rejects(async () => tool.call({ service: 'cloud-api' }), /sls_invalid_response/);
});

test('distinguishes an incomplete result from a complete empty window', async () => {
  const tool = createSlsTool(async ({ limit, query }) => {
    assert.equal(limit, 100);
    assert.doesNotMatch(query, /content:/);
    return { rows: [], complete: false };
  }, () => now);
  assert.deepEqual((await tool.call({ service: 'studio', limit: 100 })).structuredContent,
    { service: 'studio', complete: false, logs: [] });
});

test('does not expose mismatched or malformed rows', async () => {
  const tool = createSlsTool(async () => ({ rows: [row, { ...row, '__tag__:_container_name_': 'studio' }], complete: true }), () => now);
  await assert.rejects(async () => tool.call({ service: 'cloud-api' }), /sls_invalid_response/);
});

test('scopes shared Kong container names to the selected workload', async () => {
  const tool = createSlsTool(async ({ query }) => {
    assert.match(query, /__tag__:_pod_name_: apps-internal-kong-\*/);
    assert.match(query, /__tag__:_container_name_: "kong"/);
    return { rows: [{ ...row, '__tag__:_container_name_': 'kong',
      '__tag__:_pod_name_': 'app-external-gateway-abc-12345' }], complete: true };
  }, () => now);
  await assert.rejects(async () => tool.call({ service: 'apps-internal-kong' }), /sls_invalid_response/);
});


test('escapes special characters in indexed search without changing the service predicate', async () => {
  const tool = createSlsTool(async ({ query }) => {
    assert.equal(query, String.raw`__tag__:_namespace_: "teamclu-prod" and __tag__:_container_name_: "cloud-api" and content: "x\" OR \"\*\?\\"`);
    return { rows: [], complete: true };
  }, () => now);
  await tool.call({ service: 'cloud-api', search: 'x" OR "*?\\' });
});

test('rejects rows outside the requested time range', async () => {
  const tool = createSlsTool(async () => ({ rows: [{ ...row, __time__: now / 1000 }], complete: true }), () => now);
  await assert.rejects(async () => tool.call({ service: 'cloud-api' }), /sls_invalid_response/);
});

test('honors subsecond time bounds when SLS timestamps use whole seconds', async () => {
  const tool = createSlsTool(async ({ from, to }) => {
    assert.equal(from, now / 1000 - 59);
    assert.equal(to, now / 1000 - 29);
    return { rows: [], complete: true };
  }, () => now);
  await tool.call({ service: 'cloud-api', from: '2026-12-01T11:59:00.500Z', to: '2026-12-01T11:59:30.500Z' });
});

test('admits one SLS query at a time and releases the slot after an upstream failure', async () => {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_resolve, fail) => { reject = fail; });
  let calls = 0;
  const tool = createSlsTool(async () => {
    calls++;
    if (calls === 1) return promise;
    return { rows: [], complete: false, truncated: true };
  }, () => now);
  const first = tool.call({ service: 'cloud-api' });
  await assert.rejects(async () => tool.call({ service: 'studio' }), /sls_busy/);
  assert.equal(calls, 1);
  reject(new Error('upstream failure'));
  await assert.rejects(async () => first, /upstream failure/);
  assert.deepEqual((await tool.call({ service: 'studio' })).structuredContent,
    { service: 'studio', complete: false, truncated: true, logs: [] });
});
