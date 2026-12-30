import test from 'node:test';
import assert from 'node:assert/strict';
import { b1Enabled } from '../../src/lib/app-api/b1-gate.js';
test('B1 cannot open on a single switch or with partial evidence configuration', () => {
  const env = { APP_API_DIRECT_KONG_ENABLED:'true', APP_API_SCOPED_KONG_ENABLED:'true',
    APP_API_B1_ENABLED:'true', APP_API_B1_DATABASE_URL:'postgresql://localhost/test',
    APP_API_SCOPED_EVIDENCE_TOKEN: Buffer.alloc(32,1).toString('base64url') };
  assert.equal(b1Enabled(env),true);
  for (const name of Object.keys(env)) assert.equal(b1Enabled({...env,[name]:undefined}),false);
  assert.equal(b1Enabled({...env,APP_API_SCOPED_EVIDENCE_TOKEN:'invalid'}),false);
  assert.equal(b1Enabled({...env,APP_API_B1_DATABASE_URL:'http://localhost/db'}),false);
});
