import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpsPolicy } from '../src/policy.js';
import { callTool, listTools, type QueryDatabase } from '../src/tools.js';

const alice = { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1 };
const policy: OpsPolicy = { members: [{ corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, roles: ['maintainer'] }] };

test('ledger query is fixed, bounded, and returns only approved columns', async () => {
  let sqlText = '';
  let params: (string | number)[] | undefined;
  const db: QueryDatabase = { unsafe: async (text, values) => {
    sqlText = text; params = values;
    return [{ filename: '20261128_a.sql', applied_at: 'now', extra: 'secret' }];
  } };
  const result = await callTool(alice, 'list_teamclu_migrations',
    { environment: 'isolated', prefix: '20261128_', limit: 2 }, policy, { isolated: db });
  assert.deepEqual(result, [{ filename: '20261128_a.sql', applied_at: 'now' }]);
  assert.match(sqlText, /_selfhost\.schema_migrations/);
  assert.deepEqual(params, ['20261128_', 2]);
  assert.equal(listTools(alice, ['isolated', 'restricted_test'], policy).length, 3);
});

test('bad inputs and direct hidden calls never reach database', async () => {
  let calls = 0;
  const db: QueryDatabase = { unsafe: async () => { calls++; return []; } };
  for (const [name, args] of [
    ['apply_migration', { environment: 'isolated' }],
    ['list_teamclu_migrations', { environment: 'restricted_test' }],
    ['list_teamclu_migrations', { environment: 'isolated', limit: 1000 }],
    ['list_teamclu_migrations', { environment: 'isolated', prefix: 'a%' }],
    ['list_teamclu_migrations', { environment: 'isolated', sql: 'select 1' }],
  ] as Array<[string, Record<string, unknown>]>) {
    await assert.rejects(callTool(alice, name, args, policy, { isolated: db }));
  }
  assert.equal(calls, 0);
});

test('schema query returns only allowlisted column names and types', async () => {
  const db: QueryDatabase = { unsafe: async (query) => {
    assert.match(query, /attname IN \('filename', 'applied_at'\)/);
    return [{ name: 'filename', data_type: 'text', not_null: true, hidden: 'secret' }];
  } };
  const result = await callTool(alice, 'list_allowed_schema',
    { environment: 'isolated' }, policy, { isolated: db });
  assert.deepEqual(result, { schema: '_selfhost', table: 'schema_migrations',
    columns: [{ name: 'filename', data_type: 'text', not_null: true }] });
});
