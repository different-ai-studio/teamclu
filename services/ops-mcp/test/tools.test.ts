import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRouter } from '../src/tools.js';
import type { OpsPolicy } from '../src/policy.js';

const maintainer = { corpId: 'wwtest', userId: 'maintainer', subject: 'wecom:wwtest:maintainer', authEpoch: 1 };
const operator = { corpId: 'wwtest', userId: 'operator', subject: 'wecom:wwtest:operator', authEpoch: 1 };
const policy: OpsPolicy = { members: [
  { ...maintainer, roles: ['maintainer'] }, { ...operator, roles: ['prod_ops'] },
] };
const studioTool = { name: 'execute_sql', inputSchema: { type: 'object' as const } };

test('local and Studio tools share discovery and call authorization', async () => {
  let connections = 0;
  const calls: unknown[] = [];
  const router = createToolRouter(async (use) => {
    connections++;
    return use({
      listTools: async () => [studioTool],
      callTool: async (name, args) => {
        calls.push({ name, args });
        return { isError: true, content: [{ type: 'text', text: 'permission denied by Studio' }] };
      },
    });
  });
  assert.deepEqual((await router.list(maintainer, policy)).map((tool) => tool.name), ['get_service_health']);
  await assert.rejects(router.call(maintainer, studioTool.name, {}, async () => policy), /forbidden/);
  assert.equal(connections, 0);
  assert.deepEqual((await router.list(operator, policy)).map((tool) => tool.name), ['get_service_health', 'execute_sql']);
  const args = { query: 'select 1' };
  assert.deepEqual((await router.call(operator, studioTool.name, args, async () => policy)).result, {
    isError: true, content: [{ type: 'text', text: 'permission denied by Studio' }],
  });
  assert.deepEqual(calls, [{ name: studioTool.name, args }]);
  await assert.rejects(router.call(operator, 'made_up_tool', {}, async () => policy), /forbidden/);
  await assert.rejects(router.call(operator, studioTool.name, args, async () => ({ members: [] })), /forbidden/);
  assert.equal(calls.length, 1);
  const local = await router.call(operator, 'get_service_health', {}, async () => policy);
  assert.deepEqual(local.result.structuredContent, { status: 'ok' });
});

test('Studio name collisions remain accessible without shadowing local tools', async () => {
  const router = createToolRouter(async (use) => use({
    listTools: async () => [{ ...studioTool, name: 'get_service_health' }],
    callTool: async (name) => ({ content: [{ type: 'text', text: name }] }),
  }));
  const tools = await router.list(operator, policy);
  assert.deepEqual(tools.map((tool) => tool.name), ['get_service_health', 'studio.get_service_health']);
  const forwarded = await router.call(operator, 'studio.get_service_health', {}, async () => policy);
  assert.deepEqual(forwarded.result.content, [{ type: 'text', text: 'get_service_health' }]);
});

test('production operators cannot discover or call Studio apply_migration', async () => {
  let connections = 0;
  const forwarded: string[] = [];
  const router = createToolRouter(async (use) => {
    connections++;
    return use({
      listTools: async () => [studioTool, { ...studioTool, name: 'apply_migration' }],
      callTool: async (name) => {
        forwarded.push(name);
        return { content: [] };
      },
    });
  });
  assert.deepEqual((await router.list(operator, policy)).map((tool) => tool.name), ['get_service_health', 'execute_sql']);
  await assert.rejects(router.call(operator, 'apply_migration', {}, async () => policy), /forbidden/);
  assert.equal(connections, 1);
  await router.call(operator, 'execute_sql', { query: 'select 1' }, async () => policy);
  assert.deepEqual(forwarded, ['execute_sql']);
});

test('Studio downtime leaves local tools available and marks discovery partial', async () => {
  const router = createToolRouter(async () => { throw new Error('Studio offline'); });
  let partial = false;
  const tools = await router.list(operator, policy, () => { partial = true; });
  assert.deepEqual(tools.map((tool) => tool.name), ['get_service_health']);
  assert.equal(partial, true);
  const local = await router.call(operator, 'get_service_health', {}, async () => policy);
  assert.deepEqual(local.result.structuredContent, { status: 'ok' });
});

test('revocation during Studio catalog discovery prevents forwarding', async () => {
  let active = policy;
  const router = createToolRouter(async (use) => use({
    listTools: async () => {
      active = { members: [] };
      return [studioTool];
    },
    callTool: async () => assert.fail('a revoked operator must not reach Studio tools/call'),
  }));
  await assert.rejects(router.call(operator, studioTool.name, {}, async () => active), /forbidden/);
});

test('the SLS tool uses current prod_ops policy even when Studio is unavailable', async () => {
  let calls = 0;
  const router = createToolRouter(async () => { throw new Error('Studio offline'); }, {
    definition: { name: 'query_sls_logs', inputSchema: { type: 'object' } },
    role: 'prod_ops', backend: 'sls',
    call: async () => { calls++; return { content: [] }; },
  });
  assert.deepEqual((await router.list(maintainer, policy)).map(({ name }) => name), ['get_service_health']);
  assert.deepEqual((await router.list(operator, policy)).map(({ name }) => name), ['get_service_health', 'query_sls_logs']);
  await assert.rejects(router.call(maintainer, 'query_sls_logs', {}, async () => policy), /forbidden/);
  await assert.rejects(router.call(operator, 'query_sls_logs', {}, async () => ({ members: [] })), /forbidden/);
  const routes: unknown[] = [];
  await router.call(operator, 'query_sls_logs', {}, async () => policy, (route) => routes.push(route));
  assert.equal(calls, 1);
  assert.deepEqual(routes, [{ tool: 'query_sls_logs', backend: 'sls' }]);
  assert.deepEqual((await createToolRouter().list(operator, policy)).map(({ name }) => name), ['get_service_health']);
});

test('direct SQL uses the same ACL and hides the Studio SQL route', async () => {
  const forwarded: string[] = [];
  const direct: unknown[] = [];
  const router = createToolRouter(async (use) => use({
    listTools: async () => [studioTool, { ...studioTool, name: 'list_tables' }],
    callTool: async (name) => {
      forwarded.push(name);
      return { content: [] };
    },
  }), {
    definition: studioTool,
    role: 'prod_ops',
    call: async (args) => {
      direct.push(args);
      return { content: [] };
    },
  });
  assert.deepEqual((await router.list(operator, policy)).map(({ name }) => name),
    ['get_service_health', 'execute_sql', 'list_tables']);
  await assert.rejects(router.call(maintainer, 'execute_sql', {}, async () => policy), /forbidden/);
  await assert.rejects(router.call(operator, 'studio.execute_sql', {}, async () => policy), /forbidden/);
  await router.call(operator, 'execute_sql', { query: 'select 1' }, async () => policy);
  await router.call(operator, 'list_tables', {}, async () => policy);
  assert.deepEqual(direct, [{ query: 'select 1' }]);
  assert.deepEqual(forwarded, ['list_tables']);
});
