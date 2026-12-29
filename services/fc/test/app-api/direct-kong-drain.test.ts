import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKongDrain, createKongShutdown } from '../../src/lib/app-api/direct-kong-runtime.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test('drain rejects queued callbacks and new writes, but waits for both jobs and uploads', async t => {
  const drain = createKongDrain();
  const ticks: (() => void)[] = [];
  t.mock.method(globalThis, 'setInterval', (tick: () => void) => {
    ticks.push(tick);
    return { unref() { return this; } };
  });
  const request = gate(), upload = gate();
  const events: string[] = [];
  const hooks = drain.guard({
    async beforeMutation() { events.push('begin'); },
    async afterMutation() { events.push('end'); },
  });
  drain.schedule(async () => {
    await hooks.beforeMutation();
    events.push('write');
    await request.wait;
    await hooks.afterMutation();
  }, 2000, 'failed');
  drain.schedule(async () => { events.push('upload'); await upload.wait; }, 25000, 'failed');
  await new Promise(resolve => setImmediate(resolve));
  let done = false;
  const stopped = drain.stop().then(() => { done = true; });
  for (const tick of ticks) tick();
  assert.throws(drain.assertRunning, /draining/);
  await assert.rejects(hooks.beforeMutation(), /draining/);
  request.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  upload.release();
  await stopped;
  assert.deepEqual(events, ['begin', 'upload', 'write', 'end']);
  await drain.stop();
});

test('stop racing a confirmed begin ends the unsent mutation only', async () => {
  for (const confirmed of [true, false]) {
    const drain = createKongDrain(), begin = gate();
    let released = 0;
    const hooks = drain.guard({
      async beforeMutation() { await begin.wait; if (!confirmed) throw Error('unknown'); },
      async afterMutation() { released++; },
    });
    const admission = hooks.beforeMutation();
    await drain.stop();
    begin.release();
    await assert.rejects(admission, confirmed ? /draining/ : /unknown/);
    assert.equal(released, confirmed ? 1 : 0);
  }
});

test('shutdown closes the listener once and allows other shutdown hooks to finish', async () => {
  const listener = gate(), jobs = gate();
  let stops = 0, closes = 0, expired = false;
  const shutdown = createKongShutdown(async () => { stops++; await jobs.wait; },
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
  const shutdown = createKongShutdown(() => gate().wait, async () => {}, timeout.release, 10);
  void shutdown();
  await timeout.wait;
});
