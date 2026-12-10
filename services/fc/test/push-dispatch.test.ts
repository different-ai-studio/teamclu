// services/fc/test/push-dispatch.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApnsPayload, dispatchPush, recipientBadge } from '../src/lib/push-dispatch.js';

function makeDeps({ recipients, claim = true, mqtt = null, sessionKind = 'regular' }) {
  const sent = [];
  const revoked = [];
  const published = [];
  return {
    sent, revoked, published,
    sb: {
      rpc(name, args) {
        if (name === 'push_idempotency_claim') {
          return Promise.resolve({ data: [{ claimed: claim }] });
        }
        if (name === 'list_session_push_targets') {
          return Promise.resolve({
            data: { sender_display_name: 'Alice', session_kind: sessionKind, recipients },
          });
        }
        throw new Error(`unexpected rpc ${name}`);
      },
      revokeToken: (t, _provider = null) => { revoked.push(t); },
      actorProfile: async (id) => (id === 'agent-a' ? { kind: 'agent', avatarUrl: null } : null),
    },
    apns: {
      send: async (token, payload, route) => {
        sent.push({ token, payload, route });
        if (token.startsWith('BAD')) return { status: 410, reason: 'Unregistered' };
        if (token.startsWith('TOPIC')) return { status: 400, reason: 'DeviceTokenNotForTopic' };
        if (token.startsWith('KEYENV')) return { status: 403, reason: 'BadEnvironmentKeyInToken' };
        return { status: 200 };
      },
    },
    mqtt: mqtt === 'none' ? undefined : (mqtt || {
      publish: async (topic, payload) => { published.push({ topic, payload }); },
    }),
    now: () => new Date('2026-05-17T03:00:00Z'),
  };
}

test('skips duplicate via idempotency', async () => {
  const d = makeDeps({ recipients: [], claim: false });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  assert.equal(r.skipped, 'duplicate');
  assert.equal(d.sent.length, 0);
});

test('skips system kind without idempotency claim', async () => {
  const d = makeDeps({ recipients: [] });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'system', content: '' }, d);
  assert.equal(r.skipped, 'system_kind');
});

test('drops muted recipient', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: true, prefs: { enabled: true },
    tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }],
    presence: [],
  }] });
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                       kind: 'text', content: 'hi' }, d);
  assert.equal(d.sent.length, 0);
});

test('drops foreground device', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }],
    presence: [{ device_id: 'D1', foreground_until: '2099-01-01T00:00:00Z' }],
  }] });
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                       kind: 'text', content: 'hi' }, d);
  assert.equal(d.sent.length, 0);
});

test('sends to active token and revokes 410', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [
      { provider: 'apns', token: 'GOOD1', device_id: 'D1' },
      { provider: 'apns', token: 'BAD2',  device_id: 'D2' },
    ],
    presence: [],
  }] });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  assert.equal(d.sent.length, 2);
  assert.deepEqual(d.revoked, ['BAD2']);
  assert.equal(r.sent, 1);
  assert.equal(r.revoked, 1);
});

test('inbox: publishes one MQTT ping per non-muted recipient', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', actor_id: 'act-1', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'T1', device_id: 'D1' }], presence: [] },
    { user_id: 'u2', actor_id: 'act-2', muted: false, prefs: { enabled: true },
      tokens: [], presence: [] },
  ], sessionKind: 'channel' });
  const r = await dispatchPush({
    id: 'm1', session_id: 'sess-xyz', sender_actor_id: 'a',
    kind: 'text', content: 'hi',
    metadata: { mention_actor_ids: ['act-2'] },
  }, d);
  assert.equal(d.published.length, 2);
  const topics = d.published.map((p) => p.topic).sort();
  assert.deepEqual(topics, ['inbox/u1', 'inbox/u2']);
  const byUser = Object.fromEntries(
    d.published.map((p) => [p.topic, JSON.parse(p.payload)]),
  );
  assert.equal(byUser['inbox/u1'].session_id, 'sess-xyz');
  assert.equal(byUser['inbox/u1'].kind, 'channel');
  assert.equal(byUser['inbox/u1'].mentioned, false);
  assert.equal(byUser['inbox/u2'].mentioned, true);
  assert.equal(typeof byUser['inbox/u1'].ts, 'number');
  assert.equal(r.inboxSent, 2);
  assert.equal(r.inboxFailed, 0);
  assert.equal(r.inboxTargets, 2);
});

test('inbox: skips muted recipients but still pings foreground / DND users', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'muted', muted: true, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'TM', device_id: 'DM' }], presence: [] },
    { user_id: 'fg', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'TF', device_id: 'DF' }],
      presence: [{ device_id: 'DF', foreground_until: '2099-01-01T00:00:00Z' }] },
  ]});
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  // muted: no APNs, no MQTT. foreground: no APNs, yes MQTT.
  assert.equal(d.sent.length, 0);
  assert.equal(d.published.length, 1);
  assert.equal(d.published[0].topic, 'inbox/fg');
});

test('inbox: deduplicates recipients by user_id', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'T1', device_id: 'D1' }], presence: [] },
    { user_id: 'u1', muted: false, prefs: { enabled: true },  // duplicate row
      tokens: [{ provider: 'apns', token: 'T2', device_id: 'D2' }], presence: [] },
  ]});
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                        kind: 'text', content: 'hi' }, d);
  assert.equal(d.published.length, 1);
  assert.equal(d.published[0].topic, 'inbox/u1');
});

test('inbox: backwards compatible when mqtt dep is absent', async () => {
  const d = makeDeps({ mqtt: 'none', recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'T1', device_id: 'D1' }], presence: [] },
  ]});
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  assert.equal(d.published.length, 0);
  assert.equal(r.inboxSent, 0);
  assert.equal(r.inboxFailed, 0);
  assert.equal(r.inboxTargets, 0);
  assert.equal(r.sent, 1); // APNs still works
});

test('inbox: MQTT publish failure is counted, does not break APNs flow', async () => {
  const failingMqtt = {
    publish: async () => { throw new Error('broker unreachable'); },
  };
  const d = makeDeps({ mqtt: failingMqtt, recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'GOOD', device_id: 'D1' }], presence: [] },
  ]});
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  assert.equal(r.sent, 1);          // APNs succeeded
  assert.equal(r.inboxSent, 0);
  assert.equal(r.inboxFailed, 1);
});

test('message push carries the reply category and what a reply needs', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }],
    presence: [],
  }] });
  await dispatchPush({ id: 'm1', team_id: 't1', session_id: 's', sender_actor_id: 'agent-a',
                       kind: 'text', content: 'hi' }, d);
  const { payload } = d.sent[0];
  assert.equal(payload.aps.category, 'SESSION_MESSAGE');
  assert.equal(payload.data.team_id, 't1');
  assert.equal(payload.data.sender_actor_id, 'agent-a');
  assert.equal(payload.data.message_id, 'm1');
});

test('payload without team still builds (older callers)', () => {
  const p = buildApnsPayload({ title: 'A', body: 'b', sessionId: 's', messageId: 'm' });
  assert.equal(p.data.team_id, null);
  assert.equal(p.aps.category, 'SESSION_MESSAGE');
});

test('message push asks for the service extension and a background wake', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }],
    presence: [],
  }] });
  const long = 'x'.repeat(500);
  await dispatchPush({ id: 'm1', team_id: 't1', session_id: 's', sender_actor_id: 'agent-a',
                       kind: 'text', content: long }, d);
  const { payload } = d.sent[0];
  assert.equal(payload.aps['mutable-content'], 1);
  assert.equal(payload.aps['content-available'], 1);
  assert.equal(payload.data.sender_kind, 'agent');
  assert.equal(payload.data.sender_avatar_url, null);
  assert.ok(payload.data.preview.length > payload.aps.alert.body.length, 'preview is the longer text');
  assert.ok(payload.data.preview.length <= 401);
});

test('a failing profile lookup still sends the push', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }],
    presence: [],
  }] });
  d.sb.actorProfile = async () => { throw new Error('db down'); };
  const r = await dispatchPush({ id: 'm1', team_id: 't1', session_id: 's', sender_actor_id: 'a',
                                  kind: 'text', content: 'hi' }, d);
  assert.equal(r.sent, 1);
  assert.equal(d.sent[0].payload.data.sender_kind, null);
});

test('each push uses its token row\'s topic and environment (#2050)', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [
      { provider: 'apns', token: 'GOOD1', device_id: 'D1', apns_topic: 'com.teamclu', apns_environment: 'sandbox' },
      { provider: 'apns', token: 'GOOD2', device_id: 'D2' },
    ],
    presence: [],
  }] });
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' }, d);
  assert.deepEqual(d.sent[0].route, { topic: 'com.teamclu', environment: 'sandbox' });
  assert.deepEqual(d.sent[1].route, { topic: null, environment: null });
});

test('DeviceTokenNotForTopic revokes; BadEnvironmentKeyInToken (FC config) does not', async () => {
  const d = makeDeps({ recipients: [{
    user_id: 'u1', muted: false, prefs: { enabled: true },
    tokens: [
      { provider: 'apns', token: 'TOPIC1', device_id: 'D1' },
      { provider: 'apns', token: 'KEYENV2', device_id: 'D2' },
    ],
    presence: [],
  }] });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' }, d);
  assert.deepEqual(d.revoked, ['TOPIC1']);
  assert.equal(r.revoked, 1);
  assert.equal(r.failed, 1);
});

test('badge is each recipient\'s own unread count, capped at 99; 1 on an older database', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true }, badge: 7,
      tokens: [{ provider: 'apns', token: 'GOOD1', device_id: 'D1' }], presence: [] },
    { user_id: 'u2', muted: false, prefs: { enabled: true }, badge: 250,
      tokens: [{ provider: 'apns', token: 'GOOD2', device_id: 'D2' }], presence: [] },
    { user_id: 'u3', muted: false, prefs: { enabled: true },
      tokens: [{ provider: 'apns', token: 'GOOD3', device_id: 'D3' }], presence: [] },
  ] });
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' }, d);
  assert.deepEqual(d.sent.map((s) => s.payload.aps.badge), [7, 99, 1]);
  assert.equal(recipientBadge(0), 0);
  assert.equal(recipientBadge(-3), 0);
  assert.equal(recipientBadge('5'), 1);
});

test('payload keeps data and copies the same keys to the top level', () => {
  const p: any = buildApnsPayload({
    title: 'A', body: 'b', sessionId: 's', messageId: 'm', teamId: 't',
    senderActorId: 'a', preview: 'p', senderKind: 'agent', senderAvatarUrl: 'u', badge: 3,
  });
  const keys = ['session_id', 'message_id', 'kind', 'team_id', 'sender_actor_id', 'preview', 'sender_kind', 'sender_avatar_url'];
  for (const k of keys) assert.equal(p[k], p.data[k], k);
  assert.equal(p.session_id, 's');
  assert.equal(p.kind, 'message');
  assert.equal(p.aps.badge, 3);
});

// ── Android via Aliyun EMAS (#2234) ─────────────────────────────────────────

function fakeAliyun({ dead = [] as string[], throws = false } = {}) {
  const calls: any[] = [];
  return {
    calls,
    async send(notice) {
      calls.push(notice);
      if (throws) throw new Error('boom');
      const gone = notice.deviceIds.filter((id) => dead.includes(id));
      return { sent: notice.deviceIds.length - gone.length, failed: 0, dead: gone, messageIds: ['x'] };
    },
  };
}

test('aliyun: tokens grouped by badge, APNs untouched, plain-text body and ext keys', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true }, badge: 2, presence: [],
      tokens: [
        { provider: 'apns', token: 'GOOD1', device_id: 'D1' },
        { provider: 'aliyun', token: 'emas-1', device_id: 'A1' },
      ] },
    { user_id: 'u2', muted: false, prefs: { enabled: true }, badge: 2, presence: [],
      tokens: [{ provider: 'aliyun', token: 'emas-2', device_id: 'A2' }] },
    { user_id: 'u3', muted: false, prefs: { enabled: true }, badge: 7, presence: [],
      tokens: [{ provider: 'aliyun', token: 'emas-3', device_id: 'A3' }] },
  ] });
  const aliyun = fakeAliyun();
  const r = await dispatchPush({
    id: 'm1', team_id: 't1', session_id: 's1', sender_actor_id: 'agent-a', kind: 'text',
    content: '[Mentioned agents: Coder]\n**hello** world',
  }, { ...d, aliyun });

  assert.equal(d.sent.length, 1, 'APNs still gets its one token');
  assert.equal(aliyun.calls.length, 2);
  const byBadge = Object.fromEntries(aliyun.calls.map((c) => [c.badge, c]));
  assert.deepEqual(byBadge[2].deviceIds, ['emas-1', 'emas-2']);
  assert.deepEqual(byBadge[7].deviceIds, ['emas-3']);
  assert.equal(byBadge[2].title, 'Alice');
  assert.equal(byBadge[2].body, '@Coder hello world');
  assert.equal(byBadge[2].sessionId, 's1');
  assert.equal(byBadge[2].ext.session_id, 's1');
  assert.equal(byBadge[2].ext.team_id, 't1');
  assert.equal(byBadge[2].ext.message_id, 'm1');
  assert.equal(byBadge[2].ext.sender_actor_id, 'agent-a');
  assert.equal(byBadge[2].ext.kind, 'message');
  assert.equal(byBadge[2].ext.sender_kind, 'agent');
  assert.equal(byBadge[2].ext.preview, '@Coder hello world');
  assert.deepEqual(r.aliyun, { targets: 3, sent: 3, failed: 0, revoked: 0 });
  assert.equal(r.sent, 1);
});

test('aliyun: dead devices are revoked under the aliyun provider only', async () => {
  const revokedWith: any[] = [];
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true }, presence: [],
      tokens: [
        { provider: 'aliyun', token: 'emas-ok', device_id: 'A1' },
        { provider: 'aliyun', token: 'emas-gone', device_id: 'A2' },
      ] },
  ] });
  d.sb.revokeToken = (t, provider) => { revokedWith.push([t, provider]); };
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' },
    { ...d, aliyun: fakeAliyun({ dead: ['emas-gone'] }) });
  assert.deepEqual(revokedWith, [['emas-gone', 'aliyun']]);
  assert.equal(r.aliyun.revoked, 1);
  assert.equal(r.aliyun.sent, 1);
});

test('aliyun: unconfigured → rows skipped, nothing thrown', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true }, presence: [],
      tokens: [{ provider: 'aliyun', token: 'emas-1', device_id: 'A1' }] },
  ] });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' }, d);
  assert.deepEqual(r.aliyun, { targets: 0, sent: 0, failed: 0, revoked: 0, skipped: 1 });
});

test('aliyun: muted, disabled, DND and foreground devices are filtered like APNs', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'muted', muted: true, prefs: { enabled: true }, presence: [],
      tokens: [{ provider: 'aliyun', token: 'm', device_id: 'AM' }] },
    { user_id: 'off', muted: false, prefs: { enabled: false }, presence: [],
      tokens: [{ provider: 'aliyun', token: 'o', device_id: 'AO' }] },
    { user_id: 'fg', muted: false, prefs: { enabled: true },
      presence: [{ device_id: 'AF', foreground_until: '2099-01-01T00:00:00Z' }],
      tokens: [{ provider: 'aliyun', token: 'f', device_id: 'AF' }] },
  ] });
  const aliyun = fakeAliyun();
  await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' }, { ...d, aliyun });
  assert.equal(aliyun.calls.length, 0);
});

test('aliyun: a throwing client is counted as failed and does not break APNs', async () => {
  const d = makeDeps({ recipients: [
    { user_id: 'u1', muted: false, prefs: { enabled: true }, presence: [],
      tokens: [
        { provider: 'apns', token: 'GOOD1', device_id: 'D1' },
        { provider: 'aliyun', token: 'emas-1', device_id: 'A1' },
      ] },
  ] });
  const r = await dispatchPush({ id: 'm1', session_id: 's', sender_actor_id: 'a', kind: 'text', content: 'hi' },
    { ...d, aliyun: fakeAliyun({ throws: true }) });
  assert.equal(r.sent, 1);
  assert.equal(r.aliyun.failed, 1);
});
