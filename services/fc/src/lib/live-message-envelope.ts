// Protobuf encoding of a persisted message as the `message.created` event that
// clients read on `amux/<team>/session/<sid>/live`.
//
// FC has no protobuf runtime, and these three messages use only strings, one
// int64, one enum, bytes and nesting, so they are written by hand here. Field
// numbers mirror `proto/teamclu.proto` (Message, SessionMessageEnvelope,
// LiveEventEnvelope); a change there must be reflected here, and
// `test/live-message-envelope.test.ts` decodes the output to pin it.
import { randomUUID } from 'node:crypto';

/** `MessageKind` values from `proto/teamclu.proto`. */
const MESSAGE_KIND: Record<string, number> = {
  text: 1,
  system: 2,
  work_event: 3,
  agent_thinking: 4,
  agent_tool_call: 5,
  agent_tool_result: 6,
  agent_reply: 7,
};

const WIRE_VARINT = 0;
const WIRE_LEN = 2;

class ProtoWriter {
  private chunks: Buffer[] = [];

  private tag(field: number, wire: number) {
    this.varint((field << 3) | wire);
  }

  private varint(value: number) {
    // Callers pass non-negative integers below 2^53 (enum values, unix seconds).
    let v = Math.floor(value);
    const bytes: number[] = [];
    while (v > 0x7f) {
      bytes.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    bytes.push(v);
    this.chunks.push(Buffer.from(bytes));
  }

  uint(field: number, value: number) {
    if (!value) return; // proto3 default — omitted on the wire
    this.tag(field, WIRE_VARINT);
    this.varint(value);
  }

  bytes(field: number, value: Uint8Array) {
    if (value.length === 0) return;
    this.tag(field, WIRE_LEN);
    this.varint(value.length);
    this.chunks.push(Buffer.from(value));
  }

  string(field: number, value: string | null | undefined) {
    if (!value) return;
    this.bytes(field, Buffer.from(value, 'utf8'));
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function unixSeconds(iso: unknown): number {
  if (typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

function metadataJson(metadata: unknown): string {
  if (metadata == null) return '';
  if (typeof metadata === 'string') return metadata;
  try {
    return JSON.stringify(metadata);
  } catch {
    return '';
  }
}

function metadataStrings(metadata: unknown, key: string): string[] {
  let m = metadata;
  if (typeof m === 'string') {
    try { m = JSON.parse(m); } catch { return []; }
  }
  const values = (m as Record<string, unknown> | null)?.[key];
  return Array.isArray(values)
    ? values.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
}

/** The subset of an `amux.messages` row this encoder reads. */
export interface LiveMessageRow {
  id: string;
  session_id: string;
  sender_actor_id?: string | null;
  kind?: string | null;
  content?: string | null;
  created_at?: string | null;
  reply_to_message_id?: string | null;
  model?: string | null;
  metadata?: unknown;
  turn_id?: string | null;
}

/**
 * Encode `row` as a `LiveEventEnvelope{event_type:"message.created"}` whose
 * body is a `SessionMessageEnvelope`. The mapping matches how the desktop
 * builds a message from a history row (`load-session-message-history.ts`), so
 * a message delivered live renders the same as it does after a reload.
 */
export function encodeMessageCreatedLiveEvent(
  row: LiveMessageRow,
  opts: { eventId?: string; now?: () => Date } = {},
): Buffer {
  const message = new ProtoWriter();
  message.string(1, row.id);
  message.string(2, row.session_id);
  message.string(3, row.sender_actor_id);
  message.uint(4, MESSAGE_KIND[row.kind ?? 'text'] ?? MESSAGE_KIND.text);
  message.string(5, row.content);
  message.uint(6, unixSeconds(row.created_at));
  message.string(7, row.reply_to_message_id);
  message.string(9, row.model);
  message.string(10, metadataJson(row.metadata));
  message.string(11, row.turn_id);
  // Senders used to set this on the proto themselves; clients render
  // attachments from it, and the daemon prefers it over the metadata copy.
  for (const url of metadataStrings(row.metadata, 'attachment_urls')) message.string(12, url);

  const sessionMessage = new ProtoWriter();
  sessionMessage.bytes(1, message.finish());
  for (const id of metadataStrings(row.metadata, 'mention_actor_ids')) sessionMessage.string(2, id);

  const now = opts.now ? opts.now() : new Date();
  const envelope = new ProtoWriter();
  envelope.string(1, opts.eventId ?? randomUUID());
  envelope.string(2, 'message.created');
  envelope.string(3, row.session_id);
  envelope.string(4, row.sender_actor_id);
  envelope.uint(5, Math.floor(now.getTime() / 1000));
  envelope.bytes(6, sessionMessage.finish());
  return envelope.finish();
}
