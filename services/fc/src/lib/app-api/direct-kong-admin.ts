import http from 'node:http';
import { ADMIN_BODY_LIMIT, createKongAdminAdapter } from './kong-admin.js';
import type { KongPublicationAdmin } from './kong-publication.js';

export const DEV_KONG_ADMIN_ORIGIN = 'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001';

export interface DirectKongAdminConfig {
  origin: string;
  timeoutMs?: number;
}

/** Legacy gateway audit only. Never follow redirects, retry or send a request body. */
export function createDirectKongFetch(config: DirectKongAdminConfig): typeof fetch {
  const { origin, timeoutMs = 10000 } = config;
  if (origin !== DEV_KONG_ADMIN_ORIGIN) throw Error('invalid Kong Admin origin');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw Error('invalid Kong Admin timeout');
  return async (input, init = {}) => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw Error('invalid Kong Admin input');
    const url = new URL(input);
    if (url.origin !== origin || url.username || url.password || url.hash) throw Error('invalid Kong Admin origin');
    if ((init.method !== undefined && init.method !== 'GET') || init.body != null) {
      throw Error('Kong reader is read-only');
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
          method: 'GET', headers: Object.fromEntries(headers), signal, agent: false,
        };
        const request = http.request(url, options, response => {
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
        request.end();
      });
    } catch {
      throw Error('Kong Admin transport unavailable');
    }
  };
}

export function createDirectKongReader(environmentId: string, config: DirectKongAdminConfig): KongPublicationAdmin {
  const send = createDirectKongFetch(config);
  return createKongAdminAdapter(environmentId, config.origin, send);
}
