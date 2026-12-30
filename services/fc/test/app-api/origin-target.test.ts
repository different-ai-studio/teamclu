import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { originTarget } from '../../src/lib/app-api/origin-target.js';

test('serving evidence binds the immutable environment and rejects a different FC target', () => {
  const row = {
    targetAppId: randomUUID(), targetAppEnvironmentId: randomUUID(), initial: false,
    environmentCode: 'e-0123456789ab', appCode: null, slug: 'test',
    functionNamingMode: 'environment_code' as const, fcFunctionName: 'e-0123456789ab', profile: null,
  };
  assert.equal(originTarget(row).originEnvironmentId, row.targetAppEnvironmentId);
  assert.equal(originTarget({ ...row, initial: true }).originEnvironmentId, undefined);
  assert.throws(() => originTarget({ ...row, fcFunctionName: 'e-222222222222' }));
  assert.throws(() => originTarget({ ...row, functionNamingMode: 'legacy' }));
  assert.throws(() => originTarget({ ...row, profile: ' ' }));
});
