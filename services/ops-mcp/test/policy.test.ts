import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorize, loadPolicy, visibleTools, type OpsPolicy } from '../src/policy.js';

const alice = { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1 };
const bob = { corpId: 'wwcorpa', userId: 'bob', subject: 'wecom:wwcorpa:bob', authEpoch: 1 };
const policy: OpsPolicy = { members: [
  { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, roles: ['maintainer'] },
  { corpId: 'wwcorpa', userId: 'bob', subject: 'wecom:wwcorpa:bob', authEpoch: 1, roles: ['prod_ops'] },
] };

test('same policy gates visibility and direct invocation', () => {
  assert.equal(visibleTools(alice, 'isolated', policy).length, 3);
  assert.equal(visibleTools(alice, 'restricted_test', policy).length, 0);
  assert.equal(authorize(alice, 'list_teamclu_migrations', 'restricted_test', policy), false);
  assert.equal(authorize(bob, 'list_teamclu_migrations', 'restricted_test', policy), true);
  assert.equal(authorize(alice, 'list_teamclu_migrations', 'prod', policy), false);
  assert.equal(authorize(bob, 'list_teamclu_migrations', 'prod', policy), true);
  assert.equal(authorize(bob, 'apply_migration', 'restricted_test', policy), false);
  assert.equal(authorize({ corpId: 'other', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1 }, 'get_service_health', 'isolated', policy), false);
  assert.equal(authorize({ corpId: 'wwcorpa', userId: 'alice', subject: 'ops/impostor', authEpoch: 1 }, 'get_service_health', 'isolated', policy), false);
});

test('policy removal takes effect on next read, including an existing identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-policy-'));
  const path = join(dir, 'policy.json');
  await writeFile(path, JSON.stringify(policy));
  assert.equal(authorize(alice, 'get_service_health', 'isolated', await loadPolicy(path)), true);
  await writeFile(path, JSON.stringify({ members: [] }));
  assert.equal(authorize(alice, 'get_service_health', 'isolated', await loadPolicy(path)), false);
});

test('policy rejects missing epochs and duplicate member bindings', async (t) => {
  const { rm } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'ops-invalid-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'policy.json');
  const [member] = policy.members;
  for (const members of [[{ ...member, authEpoch: undefined }], [member, member]]) {
    await writeFile(path, JSON.stringify({ members }));
    await assert.rejects(loadPolicy(path), /invalid ops policy member/);
  }
});
