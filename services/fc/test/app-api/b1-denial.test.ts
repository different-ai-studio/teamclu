import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createB1DenialController, type B1DenialProbes } from '../../src/lib/app-api/b1-denial.js';

for (const mode of ['complete', 'partial', 'upstream', 'stale', 'replay', 'changed', 'accepted']) {
  test('edge denial independent proxy evidence: ' + mode, async () => {
    const gateway = randomUUID();
    const challenge = { edgeId: randomUUID(), gatewayEnvironmentId: gateway, gatewayGeneration: '11',
      jobId: randomUUID(), requestId: randomUUID(), snapshotHash: 'c'.repeat(64),
      gatewayHost: 'e-' + 'a'.repeat(32) + '.gateway.test', callerReservationId: randomUUID(),
      callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(), targetAppId: randomUUID(),
      targetAppEnvironmentId: randomUUID(), method: 'GET', path: '/internal/api/v1/items' };
    let reads = 0;
    const probes: B1DenialProbes = {
      async members() {
        reads++;
        return { revision: mode === 'changed' ? String(reads) : 'one', proxyIds: ['p2', 'p1'] };
      },
      async inspectDenial(input) {
        if (input.proxyId === 'p2' && mode === 'partial') throw Error('offline');
        return { ...input, status: mode === 'accepted' ? 200 : 403, upstreamHits: mode === 'upstream' ? 1 : 0,
          nonce: mode === 'replay' ? randomUUID() : input.nonce,
          challenge: mode === 'stale' ? { ...input.challenge, gatewayGeneration: '10' } : input.challenge };
      },
    };
    const saved: unknown[] = [];
    const c = createB1DenialController(async (name, args) => {
      if (name === 'app_api_b1_denial_challenges') return [challenge];
      assert.equal(name, 'app_api_b1_confirm_denial');
      assert.deepEqual(args.p_challenge, challenge);
      saved.push(...args.p_observations as unknown[]);
      return true;
    }, gateway, probes);
    await c.runOnce();
    assert.equal(saved.length, mode === 'complete' ? 2 : 0);
  });
}
