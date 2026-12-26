import { setTimeout as delay } from 'node:timers/promises';
import type { PublisherConfig } from './publisher-config.js';
import { assertUuid } from './runtime-types.js';

const FEED_TIMEOUT_MS = 12_000;
const SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;
const RECEIPT_MAX_BYTES = 4096;
const LEASE_SECONDS = 60;
type Operation = 'claim' | 'snapshot' | 'prepare' | 'renew' | 'finish';
type ObjectResponse = Record<string, unknown>;
export type PublicationError = 'PUBLISH_FAILED' | 'SIGNING_KEY_UNAVAILABLE' | 'SNAPSHOT_UNAVAILABLE';

export class FeedError extends Error {
  constructor(readonly status?: number) { super('Stage 1 publisher feed unavailable'); }
  get stale(): boolean { return this.status === 409; }
  get retryable(): boolean { return this.status === undefined || this.status === 408 || this.status === 429 || this.status >= 500; }
}

export interface PublisherJob {
  environmentId: string;
  id: string;
  generation: number;
  leaseToken: string;
}

function isObject(value: unknown): value is ObjectResponse {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readObject(response: Response, maxBytes: number): Promise<ObjectResponse> {
  const reader = response.body?.getReader();
  if (!reader) throw new FeedError();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!/^application\/json(?:\s*;.*)?$/i.test(response.headers.get('content-type') ?? '') ||
        Number(response.headers.get('content-length')) > maxBytes) throw Error();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw Error();
      chunks.push(value);
    }
    const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    if (!isObject(result)) throw Error();
    return result;
  } catch { throw new FeedError(); }
  finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function readClaim(result: ObjectResponse, expectedEnvironment: string): PublisherJob | null {
  if (result.job === null) return null;
  const job = result.job;
  try {
    if (!isObject(job)) throw Error();
    const { environmentId, id, generation, leaseToken } = job;
    assertUuid(environmentId); assertUuid(id); assertUuid(leaseToken);
    if (environmentId !== expectedEnvironment || job.mode !== 'stage-one-internal' ||
        !Array.isArray(job.requiredRoles) || job.requiredRoles.length !== 1 || job.requiredRoles[0] !== 'internal' ||
        typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) throw Error();
    return { environmentId, id, generation, leaseToken };
  } catch { throw new FeedError(); }
}

type FinishReceipt = { success: true; snapshotHash: string } | { success: false; errorCode: PublicationError };

export interface PublicationWindow {
  signal: AbortSignal;
  assertOpen(): void;
}

export function createPublisherFeed(config: PublisherConfig, publisherInstance: string, fetcher: typeof fetch, window?: PublicationWindow) {
  async function request(operation: Operation, fields: ObjectResponse): Promise<ObjectResponse> {
    window?.assertOpen();
    const timeout = AbortSignal.timeout(FEED_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetcher(`${config.controlPlaneOrigin}/internal/app-api/stage-one/${operation}`, {
        method: 'POST',
        redirect: 'error',
        signal: window ? AbortSignal.any([timeout, window.signal]) : timeout,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store', authorization: `Bearer ${config.serviceToken}` },
        body: JSON.stringify({ ...fields, environmentId: config.environmentId, serviceId: config.serviceId }),
      });
    } catch { throw new FeedError(); }
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw new FeedError(response.status);
    }
    const result = await readObject(response, operation === 'snapshot' ? SNAPSHOT_MAX_BYTES : RECEIPT_MAX_BYTES);
    window?.assertOpen();
    return result;
  }

  async function confirm(operation: 'prepare' | 'renew' | 'finish', body: ObjectResponse) {
    if ((await request(operation, body)).ok !== true) throw new FeedError();
  }

  return {
    async claim() {
      return readClaim(await request('claim', { publisherInstance, leaseSeconds: LEASE_SECONDS }), config.environmentId);
    },
    snapshot: (job: PublisherJob) => request('snapshot', { ...job }),
    prepare: (job: PublisherJob, snapshotHash: string) => confirm('prepare', { ...job, snapshotHash }),
    renew: (job: PublisherJob) => confirm('renew', { ...job, leaseSeconds: LEASE_SECONDS }),
    async finish(job: PublisherJob, receipt: FinishReceipt) {
      // The exact receipt is idempotent on a successful lease; renew would reject a committed ACK.
      const body = { ...job, ...receipt };
      for (let attempt = 0; ; attempt++) {
        try {
          await confirm('finish', body);
          return;
        } catch (error) {
          if (!receipt.success || !(error instanceof FeedError && error.retryable) || attempt >= 2) throw error;
          await delay(250 * 2 ** attempt, undefined, { signal: window?.signal });
        }
      }
    },
  };
}

export type PublisherFeed = ReturnType<typeof createPublisherFeed>;
