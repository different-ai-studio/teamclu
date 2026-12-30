import test from 'node:test';
import assert from 'node:assert/strict';
import { startJointFixture } from './b1-kong-fixture.js';

test(
  'B1.API real dual paths through an isolated direct controller',
  { skip: process.env.APP_API_SCOPED_LIVE === undefined, timeout: 420000 },
  async (t) => {
    assert.equal(process.env.APP_API_SCOPED_LIVE, '1');
    const receipt = await (await startJointFixture(t)).run();
    assert.equal(receipt.siblingFailures, 0);
    assert.equal(receipt.deniedUpstreamHits, 0);
    assert.equal(receipt.restartCount, 0);
    for (const status of [200, 401, 403, 404]) assert.ok(receipt.samples.some((s) => s.status === status));
    t.diagnostic(JSON.stringify(receipt));
  },
);
