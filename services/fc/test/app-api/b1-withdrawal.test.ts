import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createB1AckReader, settleB1Withdrawal } from '../../src/lib/app-api/b1-withdrawal.js';
import { createScopedWithdrawalController } from '../../src/lib/app-api/scoped-withdrawal.js';
import { servingFixture } from './b1-fixture.js';

const { teamId, scope, source } = servingFixture();
const { appId, appEnvironmentId, gatewayEnvironmentId: g1 } = scope;
const op = { teamId, appId, appEnvironmentId, operationId: randomUUID(), attemptId: null,
  generation: '7', bindingRevision: source.bindingRevision };
const g2 = randomUUID();

test('processed count never substitutes for the full gateway receipt', async () => {
  const events: string[] = [];
  const controller = {
    async runOnce() { assert.fail(); },
    async reconcileWithdrawal(id: string, gateway: string) {
      assert.equal(id, op.operationId);
      events.push('reconcile ' + gateway);
      return 1;
    },
  };
  const partial = createB1AckReader(async (name, args) => {
    assert.equal(name, 'app_api_b1_withdrawal_ack');
    assert.deepEqual(args, { fence: op, gateway: g1 });
    events.push('read');
    return false;
  });
  assert.equal(await settleB1Withdrawal(op, g1, controller, partial), 'pending');
  assert.deepEqual(events, ['reconcile ' + g1, 'read']);
});

test('restart with an empty challenge list requires affirmative readback for this gateway', async () => {
  const confirmed = createB1AckReader(async (_, { gateway }) => gateway === g1);
  function restart(gatewayEnvironmentId: string) {
    return createScopedWithdrawalController({
      gatewayEnvironmentId, reader: () => assert.fail(), report: () => assert.fail(),
      async rpc() { return []; },
    });
  }
  assert.equal(await settleB1Withdrawal(op, g1, restart(g1), confirmed), 'confirmed');
  assert.equal(await settleB1Withdrawal(op, g2, restart(g2), confirmed), 'pending');
  await assert.rejects(settleB1Withdrawal(op, g1, restart(g2), confirmed), /Wrong gateway/);
  for (const result of ['true', 1, null, [], { confirmed: true }]) {
    const read = createB1AckReader(async () => result);
    assert.equal(await settleB1Withdrawal(op, g1, restart(g1), read), 'pending');
  }
  const offline = createB1AckReader(async () => { throw Error('unavailable'); });
  await assert.rejects(settleB1Withdrawal(op, g1, restart(g1), offline), /unavailable/);
});

test('only undeploy fences are reconciled and in-flight mutations cannot redirect readback', async () => {
  let calls = 0;
  const input = { ...op };
  const controller = {
    async runOnce() { assert.fail(); },
    async reconcileWithdrawal() { calls++; input.operationId = randomUUID(); return 0; },
  };
  const read = createB1AckReader(async (_, { fence }) => {
    assert.deepEqual(fence, op);
    return true;
  });
  for (const bad of [{ attemptId: randomUUID() }, { generation: '01' }, { appEnvironmentId: '' }]) {
    await assert.rejects(settleB1Withdrawal({ ...op, ...bad } as typeof op, g1, controller, read));
  }
  assert.equal(calls, 0);
  assert.equal(await settleB1Withdrawal(input, g1, controller, read), 'confirmed');
  assert.equal(calls, 1);
});

test('settlement passes only the seven undeploy fence fields to a custom receipt reader', async () => {
  const operation = { ...op, extra: 'local-only' };
  const controller = {
    async runOnce() { assert.fail(); },
    async reconcileWithdrawal() { return 0; },
  };
  assert.equal(await settleB1Withdrawal(operation, g1, controller, async (fence) => {
    assert.deepEqual(fence, op);
    return true;
  }), 'confirmed');
});

test('direct ACK reads omit extra operation fields from the exact-match RPC payload', async () => {
  const operation = { ...op, extra: 'local-only' };
  const read = createB1AckReader(async (_, args) => {
    assert.deepEqual(args, { fence: op, gateway: g1 });
    return true;
  });
  assert.equal(await read(operation, g1), true);
});

test('a restart checks every original gateway, even when the queue now contains only one', async () => {
  const seen: unknown[] = [];
  const { withdrawalReady } = await import('../../src/lib/app-api/b1-withdrawal.js');
  const fence = { ...op, environmentId: appEnvironmentId };
  assert.equal(await withdrawalReady(fence, async (name,args) => {
    if (name.endsWith('_scope')) return {...op,gateways:[g1,g2]};
    seen.push(args.gateway);
    return args.gateway === g2;
  }),false);
  assert.deepEqual(seen,[g1,g2]);
  for (const gateways of [[], [g1,g1]]) {
    await assert.rejects(withdrawalReady(fence,async () => ({...op,gateways})));
  }
  await assert.rejects(withdrawalReady(fence,async () => ({...op,operationId:randomUUID(),gateways:[g2]})));
  assert.equal(await withdrawalReady(fence,async name => name.endsWith('_scope') ? {...op,gateways:[g1,g2]} : true),true);
});
