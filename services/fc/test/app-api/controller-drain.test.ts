import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createControllerDrain, createControllerShutdown } from '../../src/lib/app-api/controller-drain.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test('draining stops polling and waits for active work', async t => {
  const drain = createControllerDrain();
  const ticks: (() => void)[] = [];
  t.mock.method(globalThis, 'setInterval', (tick: () => void) => {
    ticks.push(tick);
    return { unref() { return this; } };
  });
  const task = gate();
  let calls = 0, finished = false;
  drain.schedule(async () => { calls++; await task.wait; }, 2000, 'failed');
  ticks[0]();
  const stopped = drain.stop().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  task.release();
  await stopped;
  ticks[0]();
  assert.equal(calls, 1);
  await drain.stop();
});

test('shutdown closes the listener once and allows other shutdown hooks to finish', async () => {
  const listener = gate(), jobs = gate();
  let stops = 0, closes = 0, expired = false;
  const shutdown = createControllerShutdown(async () => { stops++; await jobs.wait; },
    async () => { closes++; await listener.wait; }, () => { expired = true; }, 1000);
  const first = shutdown();
  assert.equal(shutdown(), first);
  assert.equal(stops, 1);
  assert.equal(closes, 1);
  listener.release();
  jobs.release();
  await first;
  assert.equal(expired, false);
});

test('shutdown has a bounded grace period when a task never settles', async () => {
  const timeout = gate();
  const shutdown = createControllerShutdown(() => gate().wait, async () => {}, timeout.release, 10);
  void shutdown();
  await timeout.wait;
});
