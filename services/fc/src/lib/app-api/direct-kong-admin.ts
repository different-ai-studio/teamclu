import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { ADMIN_BODY_LIMIT, createKongAdminAdapter } from './kong-admin.js';
import type { KongPublicationAdmin } from './kong-publisher.js';

export const DEV_KONG_ADMIN_ORIGIN = 'https://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8444';

export interface DirectKongAdminConfig {
  origin: string;
  ca: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
  timeoutMs?: number;
}

export interface KongMutationHooks {
  beforeMutation(): Promise<void>;
  afterMutation(): Promise<void>;
}

export class KongMutationUncertainError extends Error {
  constructor() {
    super('Kong Admin mutation outcome uncertain');
    this.name = 'KongMutationUncertainError';
  }
}

/** Internal JSON requests only. No global fetch dispatcher, redirect handling or automatic retries. */
export function createDirectKongFetch(config: DirectKongAdminConfig): typeof fetch {
  const { origin, ca, cert, key, timeoutMs = 10000 } = config;
  if (origin !== DEV_KONG_ADMIN_ORIGIN) throw Error('invalid Kong Admin origin');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw Error('invalid Kong Admin timeout');
  if (!ca?.length || !cert?.length || !key?.length) throw Error('Kong Admin mTLS credentials required');
  const secureContext = createSecureContext({ ca, cert, key, minVersion: 'TLSv1.2' });

  return async (input, init = {}) => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw Error('invalid Kong Admin input');
    const url = new URL(input);
    if (url.origin !== origin || url.username || url.password || url.hash) throw Error('invalid Kong Admin origin');
    const { method = 'GET', body } = init;
    if (body != null && (typeof body !== 'string' || Buffer.byteLength(body) > ADMIN_BODY_LIMIT)) {
      throw Error('invalid Kong Admin body');
    }
    const headers = new Headers(init.headers);
    if ([...headers.keys()].some(name => name !== 'content-type' && name !== 'accept')) {
      throw Error('invalid Kong Admin headers');
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
    try {
      return await new Promise<Response>((resolve, reject) => {
        const options = {
          method, headers: Object.fromEntries(headers), signal, agent: false,
          secureContext, servername: url.hostname, rejectUnauthorized: true,
        };
        const request = https.request(url, options, response => {
          // Wait for the complete HTTP exchange, including bodies discarded by write().
          const status = response.statusCode!;
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('error', reject);
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > ADMIN_BODY_LIMIT) response.destroy(Error('response too large'));
            else if (status >= 200 && status < 300) chunks.push(chunk);
          });
          response.on('end', () => {
            if (!response.complete || size > ADMIN_BODY_LIMIT) return reject(Error('incomplete response'));
            if (status < 200 || status > 599 || ([204, 205].includes(status) && size)) {
              return reject(Error('invalid status'));
            }
            resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status }));
          });
          if (Number(response.headers['content-length']) > ADMIN_BODY_LIMIT) response.destroy(Error('response too large'));
        });
        request.on('error', reject);
        request.end(body);
      });
    } catch {
      throw Error('Kong Admin transport unavailable');
    }
  };
}

export function createDirectKongAdmin(
  environmentId: string, hooks: KongMutationHooks, config: DirectKongAdminConfig,
): KongPublicationAdmin {
  if (typeof hooks?.beforeMutation !== 'function' || typeof hooks.afterMutation !== 'function') {
    throw Error('Kong Admin mutation hooks required');
  }
  const send = createDirectKongFetch(config);
  let pending = false;
  async function beforeMutation() {
    if (pending) throw new KongMutationUncertainError();
    pending = true;
    try { await hooks.beforeMutation(); }
    catch (error) { pending = false; throw error; }
  }
  return createKongAdminAdapter(environmentId, config.origin, async (url, init) => {
    if (!init.method || init.method === 'GET') {
      if (pending) throw new KongMutationUncertainError();
      return send(url, init);
    }
    try {
      const response = await send(url, init);
      const rejected = response.status >= 400 && response.status < 500 && response.status !== 408;
      if (![200, 201, 204].includes(response.status) && !rejected) throw new KongMutationUncertainError();
      await hooks.afterMutation();
      pending = false;
      return response;
    } catch {
      // Keep the durable marker and refuse further use, even if a publisher catches this error.
      throw new KongMutationUncertainError();
    }
  }, beforeMutation, undefined, { updatePluginsInPlace: true });
}
