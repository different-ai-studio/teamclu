// Live Activity end push on a turn's agent_reply (#1706).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiveActivityEndPayload,
  endLiveActivities,
  endSessionLiveActivities,
  liveActivityLine,
} from '../src/lib/push-dispatch.js';

const NOW = new Date('2026-12-02T08:00:00Z');
const NOW_UNIX = Math.floor(NOW.getTime() / 1000);

function makeDeps({ rows = [], answers = {}, lookupError = null, deleteError = null } = {}) {
  const sent: Array<{ token: string; payload: any; route?: any }> = [];
  const deleted: Array<{ sessionId: string; tokens: string[] }> = [];
  return {
    sent,
    deleted,
    now: () => NOW,
    sb: {
      listLiveActivityTokens: async (sessionId: string) => {
        if (lookupError) throw lookupError;
        return rows.filter((r: any) => r.session_id === sessionId);
      },
      deleteLiveActivityTokens: async (sessionId: string, tokens: string[]) => {
        if (deleteError) throw deleteError;
        deleted.push({ sessionId, tokens });
      },
    },
    apns: {
      send: async () => { throw new Error('alert push must not be used for a live activity'); },
      sendLiveActivity: async (token: string, payload: any, route?: any) => {
        sent.push({ token, payload, route });
        const answer = (answers as any)[token];
        if (answer instanceof Error) throw answer;
        return answer ?? { status: 200, reason: null };
      },
    },
  };
}

const reply = {
  id: 'm1', team_id: 't1', session_id: 's1', sender_actor_id: 'agent-1',
  kind: 'agent_reply', content: '**Done.** The build is green.',
};

test('ends every activity registered for the session and drops the sent tokens', async () => {
  const d = makeDeps({ rows: [
    { session_id: 's1', user_id: 'u1', device_id: 'iphone', token: 'aa01' },
    { session_id: 's1', user_id: 'u1', device_id: 'ipad', token: 'aa02' },
    { session_id: 's2', user_id: 'u1', device_id: 'iphone', token: 'bb01' },
  ] });
  const r = await endLiveActivities(reply, d);
  assert.deepEqual(r, { targets: 2, sent: 2, gone: 0, failed: 0 });
  assert.deepEqual(d.sent.map((s) => s.token), ['aa01', 'aa02']);
  assert.deepEqual(d.deleted, [{ sessionId: 's1', tokens: ['aa01', 'aa02'] }]);
  assert.equal(d.sent[0].payload.aps.event, 'end');
  assert.equal(d.sent[0].payload.aps['content-state'].line, 'Done. The build is green.');
});

test('only agent_reply rows end an activity', async () => {
  const d = makeDeps({ rows: [{ session_id: 's1', user_id: 'u1', device_id: 'x', token: 'aa01' }] });
  for (const kind of ['text', 'system', 'agent_thinking']) {
    const r = await endLiveActivities({ ...reply, kind }, d);
    assert.deepEqual(r, { skipped: 'kind' });
  }
  assert.equal(d.sent.length, 0);
});

test('a token APNs reports gone is dropped; a transient failure keeps its row', async () => {
  const d = makeDeps({
    rows: [
      { session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01' },
      { session_id: 's1', user_id: 'u2', device_id: 'b', token: 'aa02' },
      { session_id: 's1', user_id: 'u3', device_id: 'c', token: 'aa03' },
      { session_id: 's1', user_id: 'u4', device_id: 'd', token: 'aa04' },
    ],
    answers: {
      aa01: { status: 410, reason: 'Unregistered' },
      aa02: { status: 400, reason: 'BadDeviceToken' },
      aa03: { status: 500, reason: 'InternalServerError' },
      aa04: new Error('socket hang up'),
    },
  });
  const r = await endLiveActivities(reply, d);
  assert.deepEqual(r, { targets: 4, sent: 0, gone: 2, failed: 2 });
  assert.deepEqual(d.deleted, [{ sessionId: 's1', tokens: ['aa01', 'aa02'] }]);
});

test('no tokens: nothing sent, nothing deleted', async () => {
  const d = makeDeps();
  assert.deepEqual(await endLiveActivities(reply, d), { targets: 0, sent: 0 });
  assert.equal(d.deleted.length, 0);
});

test('a lookup failure is reported, not thrown', async () => {
  const d = makeDeps({ lookupError: new Error('pg down') });
  const r = await endLiveActivities(reply, d);
  assert.deepEqual(r, { failed: 'lookup', targets: 0, sent: 0 });
});

test('a cleanup failure does not change the send result', async () => {
  const d = makeDeps({
    rows: [{ session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01' }],
    deleteError: new Error('pg down'),
  });
  assert.deepEqual(await endLiveActivities(reply, d), { targets: 1, sent: 1, gone: 0, failed: 0 });
});

test('deps without live activity support are skipped (older adapters, tests)', async () => {
  const r = await endLiveActivities(reply, { sb: {}, apns: { send: async () => ({ status: 200 }) } });
  assert.deepEqual(r, { skipped: 'unsupported' });
});

test('end payload: APNs fields in Unix seconds, content-state date in Foundation seconds', () => {
  const p = buildLiveActivityEndPayload({ line: 'hi', now: NOW });
  assert.equal(p.aps.timestamp, NOW_UNIX);
  assert.equal(p.aps.event, 'end');
  assert.equal(p.aps['dismissal-date'], NOW_UNIX + 600);
  assert.deepEqual(Object.keys(p.aps['content-state']).sort(), ['line', 'phase', 'updatedAt']);
  assert.equal(p.aps['content-state'].phase, 'done');
  // Swift's JSONDecoder decodes Date as seconds since 2001-01-01.
  assert.equal(p.aps['content-state'].updatedAt, NOW_UNIX - 978_307_200);
});

test('liveActivityLine: one plain line, capped', () => {
  assert.equal(liveActivityLine('# Title\n\n- item **one**\n- `two`'), 'Title item one two');
  assert.equal(liveActivityLine('See [the docs](https://x.y) and ![pic](a.png)'), 'See the docs and pic');
  assert.equal(liveActivityLine('before\n```js\nconst a = 1;\n```\nafter'), 'before after');
  assert.equal(liveActivityLine('keep snake_case_names'), 'keep snake_case_names');
  assert.equal(liveActivityLine(null), '');
  const long = 'x'.repeat(200);
  assert.equal(liveActivityLine(long), `${'x'.repeat(160)}…`);
});

test('ends only the replying agent\'s activities, plus rows that name no agent (#2050)', async () => {
  const d = makeDeps({ rows: [
    { session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01', agent_actor_id: 'agent-1' },
    { session_id: 's1', user_id: 'u1', device_id: 'b', token: 'aa02', agent_actor_id: 'agent-2' },
    { session_id: 's1', user_id: 'u2', device_id: 'c', token: 'aa03', agent_actor_id: null },
  ] });
  const r = await endLiveActivities(reply, d);
  assert.deepEqual(r, { targets: 2, sent: 2, gone: 0, failed: 0 });
  assert.deepEqual(d.sent.map((s) => s.token), ['aa01', 'aa03']);
  assert.deepEqual(d.deleted, [{ sessionId: 's1', tokens: ['aa01', 'aa03'] }]);
});

test('rows idle for 12h are deleted without a push', async () => {
  const old = new Date(NOW.getTime() - 13 * 3600 * 1000).toISOString();
  const fresh = new Date(NOW.getTime() - 60 * 1000).toISOString();
  const d = makeDeps({ rows: [
    { session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01', updated_at: old },
    { session_id: 's1', user_id: 'u1', device_id: 'b', token: 'aa02', updated_at: fresh },
  ] });
  const r = await endLiveActivities(reply, d);
  assert.deepEqual(r, { targets: 1, sent: 1, gone: 0, failed: 0, stale: 1 });
  assert.deepEqual(d.sent.map((s) => s.token), ['aa02']);
  assert.deepEqual(d.deleted, [{ sessionId: 's1', tokens: ['aa01', 'aa02'] }]);
});

test('each end goes out with its device\'s APNs topic and host', async () => {
  const d = makeDeps({ rows: [
    { session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01',
      apns_topic: 'com.teamclu.mobile', apns_environment: 'sandbox' },
    { session_id: 's1', user_id: 'u1', device_id: 'b', token: 'aa02' },
  ] });
  await endLiveActivities(reply, d);
  assert.deepEqual(d.sent[0].route, { topic: 'com.teamclu.mobile', environment: 'sandbox' });
  assert.deepEqual(d.sent[1].route, { topic: null, environment: null });
});

test('DeviceTokenNotForTopic counts as gone', async () => {
  const d = makeDeps({
    rows: [{ session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01' }],
    answers: { aa01: { status: 400, reason: 'DeviceTokenNotForTopic' } },
  });
  assert.deepEqual(await endLiveActivities(reply, d), { targets: 1, sent: 0, gone: 1, failed: 0 });
  assert.deepEqual(d.deleted, [{ sessionId: 's1', tokens: ['aa01'] }]);
});

test('endSessionLiveActivities (daemon turn end) filters by agent and sends an empty line', async () => {
  const d = makeDeps({ rows: [
    { session_id: 's1', user_id: 'u1', device_id: 'a', token: 'aa01', agent_actor_id: 'agent-1' },
    { session_id: 's1', user_id: 'u1', device_id: 'b', token: 'aa02', agent_actor_id: 'agent-2' },
  ] });
  const r = await endSessionLiveActivities({ sessionId: 's1', agentActorId: 'agent-2' }, d);
  assert.deepEqual(r, { targets: 1, sent: 1, gone: 0, failed: 0 });
  assert.deepEqual(d.sent.map((s) => s.token), ['aa02']);
  assert.equal(d.sent[0].payload.aps['content-state'].line, '');
  assert.equal(d.sent[0].payload.aps.event, 'end');
});
