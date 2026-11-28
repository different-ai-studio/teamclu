import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorize, loadPolicy, visibleTools } from '../src/policy.mjs';

const alice = { corpId: 'corp-a', userId: 'alice', subject: 'ops/alice' };
const bob = { corpId: 'corp-a', userId: 'bob', subject: 'ops/bob' };
const policy = { members: [
  { corpId: 'corp-a', userId: 'alice', subject: 'ops/alice', roles: ['maintainer'] },
  { corpId: 'corp-a', userId: 'bob', subject: 'ops/bob', roles: ['prod_ops'] },
] };

test('same policy gates visibility and direct invocation', () => {
  assert.equal(visibleTools(alice, 'isolated', policy).length, 3);
  assert.equal(visibleTools(alice, 'prod', policy).length, 0);
  assert.equal(authorize(alice, 'list_teamclu_migrations', 'prod', policy), false);
  assert.equal(authorize(bob, 'list_teamclu_migrations', 'prod', policy), true);
  assert.equal(authorize(bob, 'apply_migration', 'prod', policy), false);
  assert.equal(authorize({ corpId: 'other', userId: 'alice', subject: 'ops/alice' }, 'get_service_health', 'isolated', policy), false);
  assert.equal(authorize({ corpId: 'corp-a', userId: 'alice', subject: 'ops/impostor' }, 'get_service_health', 'isolated', policy), false);
});

test('policy removal takes effect on next read, including an existing identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-policy-'));
  const path = join(dir, 'policy.json');
  await writeFile(path, JSON.stringify(policy));
  assert.equal(authorize(alice, 'get_service_health', 'isolated', await loadPolicy(path)), true);
  await writeFile(path, JSON.stringify({ members: [] }));
  assert.equal(authorize(alice, 'get_service_health', 'isolated', await loadPolicy(path)), false);
});
