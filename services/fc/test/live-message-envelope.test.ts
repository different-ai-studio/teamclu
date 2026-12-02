// FC publishes human messages on `session/<sid>/live` after persisting them,
// because the member MQTT ACL does not let clients publish there (EMQX drops a
// denied publish after acknowledging it). These tests decode the bytes with a
// minimal protobuf reader to pin the wire shape against proto/teamclu.proto,
// and pin which rows the fan-out publishes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeMessageCreatedLiveEvent } from '../src/lib/live-message-envelope.js';
import { fanoutMessage, publishSessionLive } from '../src/lib/push-dispatch.js';

type Field = { field: number; value: number | Buffer };

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let mul = 1;
  for (;;) {
    const b = buf[pos++];
    result += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [result, pos];
    mul *= 0x80;
  }
}

function decode(buf: Buffer): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const [v, p2] = readVarint(buf, p1);
      out.push({ field, value: v });
      pos = p2;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, p1);
      out.push({ field, value: buf.subarray(p2, p2 + len) });
      pos = p2 + len;
    } else {
      throw new Error(`unexpected wire type ${wire}`);
    }
  }
  return out;
}

const one = (fields: Field[], n: number) => fields.find((f) => f.field === n)?.value;
const str = (fields: Field[], n: number) => {
  const v = one(fields, n);
  return Buffer.isBuffer(v) ? v.toString('utf8') : undefined;
};

const ROW = {
  id: '736cca17-3f68-406d-a499-b083be81d71f',
  team_id: 'team-1',
  session_id: 'sess-1',
  turn_id: null,
  sender_actor_id: 'human-1',
  reply_to_message_id: 'parent-1',
  kind: 'text',
  content: '[Mentioned agents: Bot]\n\n你好 bing',
  metadata: {
    mention_actor_ids: ['agent-1', 'agent-2'],
    attachment_urls: ['https://storage.example/a.png', 'https://storage.example/b.pdf'],
  },
  model: null,
  created_at: '2026-12-02T06:29:40.123+00:00',
};

test('encodes LiveEventEnvelope → SessionMessageEnvelope → Message', () => {
  const bytes = encodeMessageCreatedLiveEvent(ROW, {
    eventId: 'evt-1',
    now: () => new Date('2026-12-02T06:29:41Z'),
  });

  const env = decode(bytes);
  assert.equal(str(env, 1), 'evt-1');
  assert.equal(str(env, 2), 'message.created');
  assert.equal(str(env, 3), 'sess-1');
  assert.equal(str(env, 4), 'human-1');
  assert.equal(one(env, 5), Date.parse('2026-12-02T06:29:41Z') / 1000);

  const sessionMessage = decode(one(env, 6) as Buffer);
  assert.deepEqual(
    sessionMessage.filter((f) => f.field === 2).map((f) => (f.value as Buffer).toString()),
    ['agent-1', 'agent-2'],
  );

  const msg = decode(one(sessionMessage, 1) as Buffer);
  assert.equal(str(msg, 1), ROW.id);
  assert.equal(str(msg, 2), 'sess-1');
  assert.equal(str(msg, 3), 'human-1');
  assert.equal(one(msg, 4), 1, 'MessageKind.TEXT');
  assert.equal(str(msg, 5), ROW.content, 'UTF-8 content survives');
  assert.equal(one(msg, 6), Math.floor(Date.parse(ROW.created_at) / 1000));
  assert.equal(str(msg, 7), 'parent-1');
  assert.deepEqual(JSON.parse(str(msg, 10)!), ROW.metadata);
  assert.equal(one(msg, 9), undefined, 'null model omitted');
  assert.equal(one(msg, 11), undefined, 'null turn_id omitted');
  assert.deepEqual(
    msg.filter((f) => f.field === 12).map((f) => (f.value as Buffer).toString()),
    ROW.metadata.attachment_urls,
    'attachment_urls lifted onto the proto',
  );
});

test('accepts metadata stored as a JSON string', () => {
  const bytes = encodeMessageCreatedLiveEvent({
    ...ROW,
    metadata: JSON.stringify({ mention_actor_ids: ['agent-9'] }),
  });
  const sessionMessage = decode(one(decode(bytes), 6) as Buffer);
  assert.equal(str(sessionMessage, 2), 'agent-9');
});

function makeDeps({ publishThrows = false } = {}) {
  const published: { topic: string; payload: unknown }[] = [];
  return {
    published,
    sb: {
      rpc(name: string) {
        if (name === 'push_idempotency_claim') return Promise.resolve({ data: [{ claimed: true }] });
        if (name === 'list_session_push_targets') {
          return Promise.resolve({ data: { sender_display_name: 'A', recipients: [] } });
        }
        throw new Error(`unexpected rpc ${name}`);
      },
      revokeToken: () => {},
      listSessionAgentActorIds: async () => ['agent-1'],
    },
    apns: { send: async () => ({ status: 200 }) },
    mqtt: {
      publish: async (topic: string, payload: unknown) => {
        if (publishThrows && topic.endsWith('/live')) throw new Error('down');
        published.push({ topic, payload });
      },
    },
    now: () => new Date('2026-12-02T06:29:41Z'),
  };
}

test('fan-out publishes a text row on the session live topic', async () => {
  const d = makeDeps();
  const r = await fanoutMessage(ROW, d);

  assert.deepEqual(r.sessionLive, { sent: 1 });
  const live = d.published.filter((p) => p.topic === 'amux/team-1/session/sess-1/live');
  assert.equal(live.length, 1);
  assert.ok(Buffer.isBuffer(live[0].payload), 'protobuf bytes, not JSON');
  assert.equal(str(decode(live[0].payload as Buffer), 2), 'message.created');
});

test('non-text rows are left to their own publishers', async () => {
  for (const kind of ['agent_reply', 'system', 'app_action', 'idea_event']) {
    const d = makeDeps();
    const r = await publishSessionLive({ ...ROW, kind }, d);
    assert.deepEqual(r, { skipped: 'kind' }, kind);
    assert.equal(d.published.length, 0, kind);
  }
});

test('a live publish failure does not stop the rest of the fan-out', async () => {
  const d = makeDeps({ publishThrows: true });
  const r = await fanoutMessage(ROW, d);
  assert.deepEqual(r.sessionLive, { failed: 1 });
  assert.equal(r.agentInbox.sent, 1);
});

test('rows without a team are skipped', async () => {
  const d = makeDeps();
  const r = await publishSessionLive({ ...ROW, team_id: null }, d);
  assert.deepEqual(r, { skipped: 'incomplete_row' });
});
