import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorize, loadPolicy, type OpsPolicy } from '../src/policy.js';

const alice = { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1 };
const bob = { corpId: 'wwcorpa', userId: 'bob', subject: 'wecom:wwcorpa:bob', authEpoch: 1 };
const policy: OpsPolicy = { members: [
  { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, roles: ['maintainer'] },
  { corpId: 'wwcorpa', userId: 'bob', subject: 'wecom:wwcorpa:bob', authEpoch: 1, roles: ['prod_ops'] },
] };

test('only a production operator is authorized for Studio tools', () => {
  assert.equal(authorize(alice, 'maintainer', policy), true);
  assert.equal(authorize(alice, 'prod_ops', policy), false);
  assert.equal(authorize(bob, 'maintainer', policy), true);
  assert.equal(authorize(bob, 'prod_ops', policy), true);
  assert.equal(authorize({ ...alice, corpId: 'other' }, 'maintainer', policy), false);
  assert.equal(authorize({ ...alice, subject: 'ops/impostor' }, 'maintainer', policy), false);
});

test('policy removal takes effect on next read, including an existing identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-policy-'));
  const path = join(dir, 'policy.json');
  await writeFile(path, JSON.stringify(policy));
  assert.equal(authorize(alice, 'maintainer', await loadPolicy(path)), true);
  await writeFile(path, JSON.stringify({ members: [] }));
  assert.equal(authorize(alice, 'maintainer', await loadPolicy(path)), false);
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
