import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDirectController } from '../../src/lib/app-api/direct-kong-controller.js';
import type { ServiceRpc } from '../../src/lib/app-api/runtime-types.js';
import type { KongPublicationAdmin } from '../../src/lib/app-api/kong-publisher.js';

const environmentId = randomUUID();
const caller = randomUUID(), target = randomUUID();
const config = {
  APP_API_STAGE_ONE_ENABLED: 'true', APP_API_DIRECT_KONG_ENABLED: 'true',
  APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_STAGE_ONE_APP_ALLOWLIST: [caller,target].join(','),
  APP_API_STAGE_ONE_PUBLISHER_INVENTORY: '{}',
};

function setup(mode: 'ok' | 'stale' | 'uncertain' | 'lost' | 'busy' | 'rejected') {
  const calls: string[] = [];
  const finishes: unknown[] = [];
  const id = randomUUID(), lease_token = randomUUID();
  const rpc: ServiceRpc = async (name, args) => {
    const operation = name.split('_').at(-1)!;
    calls.push(operation);
    if (operation === 'claim') return [{ id, generation: 4, environment_id: environmentId, state: 'running', lease_token }];
    if (operation === 'snapshot') return { routes: [], callers: [] };
    if (operation === 'renew') return mode !== 'stale';
    if (operation === 'begin') return mode !== 'busy';
    if (operation === 'finish') {
      finishes.push(args);
      if (mode === 'rejected') return false;
      if (mode === 'lost' && finishes.length === 1) throw Error();
    }
    return true;
  };
  const controller = createDirectController(config, {
    rpc, checkKeys: async () => {},
    admin: hooks => ({
      environmentId,
      async listManaged() { return ['old']; },
      async withdrawRoute() {
        await hooks.beforeMutation();
        calls.push('write');
        if (mode === 'uncertain') throw Error();
        await hooks.afterMutation();
      },
    } as unknown as KongPublicationAdmin),
  })!;
  return { controller, calls, finishes };
}

test('direct administration is opt-in and excludes legacy publishers', () => {
  assert.equal(createDirectController({}, undefined!), null);
  assert.throws(() => createDirectController({ ...config, APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }, undefined!));
  assert.throws(() => createDirectController({ ...config, APP_API_STAGE_ONE_APP_ALLOWLIST: '' }, undefined!));
});

test('direct withdrawal records a confirmed mutation before acknowledging the generation', async () => {
  const { controller, calls, finishes } = setup('ok');
  await controller.runOnce();
  assert.deepEqual(calls.filter(op => ['begin','write','end','finish'].includes(op)), ['begin','write','end','finish']);
  assert.equal(finishes.length, 1);
  assert.match(JSON.stringify(finishes), /"p_success":true/);
});

test('a stale generation or occupied fence cannot issue an Admin write', async () => {
  for (const mode of ['stale','busy'] as const) {
    const { controller, calls } = setup(mode);
    await assert.rejects(controller.runOnce());
    assert.ok(!calls.includes('write') && !calls.includes('finish'));
  }
});

test('unknown outcome keeps persistent fence and prevents cleanup writes or ACK', async () => {
  const { controller, calls } = setup('uncertain');
  await assert.rejects(controller.runOnce());
  assert.equal(calls.filter(c => c === 'write').length, 1);
  assert.ok(!calls.includes('end') && !calls.includes('finish'));
});

test('lost committed response retries only the same ACK', async () => {
  const { controller, calls, finishes } = setup('lost');
  await controller.runOnce();
  assert.equal(finishes.length, 2);
  assert.deepEqual(finishes[0], finishes[1]);
  assert.equal(calls.filter(c => c === 'write').length, 1);
});

test('emit one allowlisted receipt only after durable ACK, never for uncertain or rejected writes', async t => {
  const events: string[] = [];
  t.mock.method(console, 'info', (line: string) => events.push(line));
  for (const mode of ['stale', 'busy', 'uncertain', 'rejected'] as const) {
    await assert.rejects(setup(mode).controller.runOnce());
  }
  assert.equal(events.length, 0);
  const { controller, finishes } = setup('lost');
  await controller.runOnce();
  assert.equal(events.length, 1);
  const ack = finishes[0] as Record<string, unknown>;
  assert.deepEqual(JSON.parse(events[0]), {
    event: 'direct_kong_ack', environmentId, generation: 4, jobId: ack.p_job_id,
    snapshotHash: ack.p_snapshot_hash, routeCount: 0,
  });
});
