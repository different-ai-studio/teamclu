import type { Hono } from 'hono';
import {
  PUBLISHER_BODY_LIMIT, PUBLISHER_OPERATIONS, PUBLISHER_REQUEST_DEADLINE_MS, type StageOnePublisher,
} from '../app-api/publisher-control-plane.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
class InvalidPublisherBody extends Error {
  constructor(readonly status: 408 | 413 | 422, readonly code: string) { super(code); }
}

async function parseBody(request: Request) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers.get('content-type') ?? '') ||
      new URL(request.url).search || !request.body) throw new InvalidPublisherBody(422, 'invalid_request');
  if (Number(request.headers.get('content-length')) > PUBLISHER_BODY_LIMIT) throw new InvalidPublisherBody(413, 'payload_too_large');
  const reader = request.body.getReader();
  const limit = AbortSignal.timeout(PUBLISHER_REQUEST_DEADLINE_MS);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  limit.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (limit.aborted) throw new InvalidPublisherBody(408, 'request_timeout');
      if (done) break;
      size += value.byteLength;
      if (size > PUBLISHER_BODY_LIMIT) {
        cancel();
        throw new InvalidPublisherBody(413, 'payload_too_large');
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
  } catch (error) {
    if (error instanceof InvalidPublisherBody) throw error;
    throw new InvalidPublisherBody(422, 'invalid_request');
  } finally {
    limit.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function registerStageOnePublisher(app: Hono, publisher: StageOnePublisher) {
  for (const operation of PUBLISHER_OPERATIONS) {
    app.post(`/internal/app-api/stage-one/${operation}`, async c => {
      const authorization = c.req.header('authorization');
      if (!publisher.acceptsBearer(authorization)) return c.json({ error: 'unauthorized' }, 401, NO_STORE);
      try {
        const body = await parseBody(c.req.raw);
        const result = await publisher.execute(operation, authorization, body);
        return c.json(result.body, result.status, NO_STORE);
      } catch (error) {
        if (error instanceof InvalidPublisherBody) return c.json({ error: error.code }, error.status, NO_STORE);
        return c.json({ error: 'publisher_unavailable' }, 503, NO_STORE);
      }
    });
  }
}
