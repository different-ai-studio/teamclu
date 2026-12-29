import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { createScopedWithdrawalController } from '../../src/lib/app-api/scoped-withdrawal.js';
import type { KongPublicationAdmin } from '../../src/lib/app-api/kong-publication.js';

function setup(mode = 'ok') {
  const gateway = uuid(),
    op = uuid(),
    stamp = new Date(Date.now() - 10000).toISOString();
  const base = {
    operationId: op,
    teamId: uuid(),
    appId: uuid(),
    appEnvironmentId: uuid(),
    gatewayEnvironmentId: gateway,
    generation: '2',
    bindingRevision: '1',
    revision: 1,
    version: 1,
    kind: 'identity',
    suspendedAt: stamp,
    gatewayGeneration: '8',
    snapshotHash: 'b'.repeat(64),
    removalRequestedAt: null,
    removedAt: null,
  };
  const caller = {
    ...base,
    requestId: uuid(),
    reservationId: uuid(),
    role: 'caller',
    secretId: uuid(),
    keyId: null,
    jobId: null,
    thumbprint: null,
  };
  const provider = {
    ...base,
    requestId: uuid(),
    reservationId: uuid(),
    role: 'provider',
    secretId: null,
    keyId: 'v2-' + uuid(),
    jobId: uuid(),
    thumbprint: 'a'.repeat(43),
    removalRequestedAt: null as string | null,
    removedAt: null as string | null,
  };
  const calls: string[] = [],
    events: unknown[] = [],
    members = [uuid(), uuid()];
  let round = 0;
  const controller = createScopedWithdrawalController({
    gatewayEnvironmentId: gateway,
    report: (event) => events.push(event),
    reader: () =>
      ({
        environmentId: gateway,
        async checkScopedWithdrawal() {
          calls.push('admin');
          if (mode === 'offline') throw Error('sensitive');
        },
      }) as unknown as KongPublicationAdmin,
    async rpc(name, args) {
      calls.push(name);
      if (name.endsWith('_metrics')) return { pendingCount: 2, oldestPendingAt: stamp };
      if (name.endsWith('_pending_withdrawals')) return [op];
      if (name.endsWith('_challenges'))
        return structuredClone(
          mode.startsWith('both') ? [caller, provider] : mode.startsWith('provider') ? [provider] : [caller],
        );
      if (name.endsWith('_removal')) {
        provider.removalRequestedAt = stamp;
        return true;
      }
      assert.equal(name, 'app_api_confirm_scoped_withdrawal');
      if (mode === 'both-conflict' || mode === 'conflict' || (mode === 'recover' && round === 1))
        throw Object.assign(Error(), { code: '40001' });
      return mode !== 'stale';
    },
    probes:
      mode === 'no-probes'
        ? undefined
        : {
            async members() {
              return { revision: mode === 'change' ? uuid() : '1', proxyIds: members };
            },
            async inspect({ proxyId, nonce, challenge }) {
              calls.push(proxyId);
              if (proxyId === members[0]) round++;
              return {
                proxyId,
                nonce: mode === 'replay' ? 'old' : nonce,
                challenge,
                references: 0,
                newRequestsDenied: mode !== 'partial' || proxyId !== members[1],
                canSign: false,
                mounted:
                  challenge.role === 'provider' && (!provider.removedAt || mode === 'provider-mounted'),
                cacheDrained: mode !== 'provider-cache',
              };
            },
          },
  });
  return {
    calls,
    events,
    provider,
    caller,
    run: () => controller.reconcileWithdrawal(op, gateway),
    poll: controller.runOnce,
  };
}
test('fresh evidence per transaction, stop at three conflicts', async () => {
  for (const [mode, count, tries] of [
    ['recover', 1, 2],
    ['conflict', 0, 3],
    ['stale', 0, 1],
  ] as const) {
    const s = setup(mode);
    assert.equal(await s.run(), count);
    assert.equal(s.calls.filter((c) => c === 'admin').length, tries);
  }
});
test('unknowns and partial observations never release cleanup or log raw errors', async () => {
  for (const mode of ['offline', 'change', 'partial', 'replay']) {
    const s = setup(mode);
    await s.poll();
    assert.ok(!s.calls.includes('app_api_confirm_scoped_withdrawal'));
    assert.doesNotMatch(JSON.stringify(s.events), /sensitive|secretId/);
    assert.match(JSON.stringify(s.events), /pendingCount/);
  }
});
test('separate administrative withdrawal, writer handoff and mounted key disappearance', async () => {
  const s = setup('provider');
  assert.equal(await s.run(), 0);
  assert.ok(s.provider.removalRequestedAt);
  assert.equal(await s.run(), 0);
  s.provider.removedAt = new Date().toISOString();
  assert.equal(await s.run(), 1);
  assert.match(JSON.stringify(s.events), /priorAssertionsMayRemainUntil/);
});
test('partial completion counts only independent confirmed identities', async () => {
  const s = setup('both');
  assert.equal(await s.run(), 1);
  assert.ok(s.provider.removalRequestedAt);
});

test('a locked caller does not starve a separate key removal', async () => {
  const s = setup('both-conflict');
  assert.equal(await s.run(), 0);
  assert.ok(s.provider.removalRequestedAt);
  assert.equal(s.calls.filter((c) => c === 'app_api_request_scoped_removal').length, 1);
});

test('a writer receipt alone cannot confirm proxy volume or cache convergence', async () => {
  for (const mode of ['provider-mounted', 'provider-cache']) {
    const s = setup(mode);
    assert.equal(await s.run(), 0);
    s.provider.removedAt = new Date().toISOString();
    assert.equal(await s.run(), 0);
    assert.ok(!s.calls.includes('app_api_confirm_scoped_withdrawal'));
  }
});
test('missing trusted inventory keeps the queue visible without reserving it', async () => {
  const s = setup('no-probes');
  await s.poll();
  assert.deepEqual(s.calls, ['app_api_withdrawal_metrics']);
  assert.match(JSON.stringify(s.events), /missingProbes/);
});
test('no cross-gateway confirmation even with a valid-looking receipt', async () => {
  const s = setup();
  s.caller.gatewayEnvironmentId = uuid();
  assert.equal(await s.run(), 0);
  assert.ok(!s.calls.includes('admin'));
});
