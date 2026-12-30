import { createHash, randomBytes } from 'node:crypto';
import { privateFcTriggerUrl, signOriginToken, type OriginAuthConfig, type OriginTarget } from '../apps-origin-auth.js';
import { appCurrentPublicUrl, parseAppPublicHost } from '../apps-public-host.js';
import { assertUuid } from './runtime-types.js';

const health = '/internal/api/health';
export const denialHeader = 'x-teamclu-internal-denial';

export type OriginHealthInput = {
  target: OriginTarget & { usesAppCodeDomain?: boolean };
  appEnvironmentId: string;
  /** Controller must verify this native URL against the current function's GetTrigger readback. */
  endpoint: string;
  region: string;
  originKey: string;
  /** Before the first whitelist change only. Never counts as post-change acceptance. */
  preflight?: OriginAuthConfig;
  current(): Promise<boolean>;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  send?: typeof fetch;
};

type Check = 'public' | 'missing' | 'wrong' | 'positive';
export type OriginHealthResult =
  | { status: 'passed'; failure: null }
  | { status: 'failed'; failure: Check }
  | { status: 'unknown'; failure: 'unavailable' };
const unavailable = { status: 'unknown', failure: 'unavailable' } as const;

// Bind the gateway's denial to the expected host mapping without exposing raw IDs.
// This is a routing marker, not authentication. The proxy strips upstream copies.
export function originDenial(appId: string, appEnvironmentId: string): string {
  return createHash('sha256').update(appId + ':' + appEnvironmentId).digest('hex');
}

async function validBody(response: Response): Promise<boolean> {
  if (!/^application\/json\s*(?:;|$)/i.test(response.headers.get('content-type') ?? '')) return false;
  const reader = response.body?.getReader();
  if (!reader) return false;
  const bytes = Buffer.alloc(4096);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) return false;
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const data = JSON.parse(bytes.toString('utf8', 0, length));
    return data?.status === 'ok' && Object.keys(data).length === 1;
  } catch {
    return false;
  }
}

export async function probeOriginHealth(input: OriginHealthInput): Promise<OriginHealthResult> {
  const { target, appEnvironmentId, originKey, preflight, send = fetch, env = process.env } = input;
  try {
    assertUuid(target.appId);
    assertUuid(appEnvironmentId);
    if (target.originEnvironmentId !== undefined && target.originEnvironmentId !== appEnvironmentId) return unavailable;
    const endpoint = privateFcTriggerUrl(input.endpoint, input.region);
    const vanity = appCurrentPublicUrl({ ...target, id: target.appId }, env);
    if (!endpoint || !vanity || new URL(vanity).origin !== vanity || !parseAppPublicHost(new URL(vanity).hostname, env) ||
        !/^[\w-]{43}$/.test(originKey) || Buffer.from(originKey, 'base64url').toString('base64url') !== originKey) return unavailable;

    const wrong = randomBytes(32).toString('base64url');
    if (wrong === originKey) return unavailable;
    const timeout = AbortSignal.timeout(12_000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const current = async () => !signal.aborted && await input.current() && !signal.aborted;
    for (const check of ['public', 'missing', 'wrong', 'positive'] as const) {
      const headers = new Headers({ accept: 'application/json', 'cache-control': 'no-cache, no-store' });
      if (check !== 'public' && preflight) {
        const jwt = await signOriginToken(preflight, target, new URL(endpoint).hostname);
        headers.set('x-teamclu-origin-authorization', 'Bearer ' + jwt);
      }
      if (check === 'wrong') headers.set('x-teamclu-origin-key', wrong);
      if (check === 'positive') headers.set('x-teamclu-origin-key', originKey);
      if (!await current()) return unavailable;
      const response = await send((check === 'public' ? vanity : endpoint) + health, {
        method: 'GET', credentials: 'omit', redirect: 'manual', signal, headers,
      });
      try {
        if (response.status >= 500 || response.status === 408 || response.status === 429) return unavailable;
        const accepted = check === 'public'
          ? response.status === 404 && response.headers.get(denialHeader) === originDenial(target.appId, appEnvironmentId)
          : response.headers.get('x-teamclu-origin-health') === 'v1' &&
            (check === 'positive' ? response.status === 200 && await validBody(response) : response.status === 401);
        if (response.redirected || !accepted) {
          return await current() ? { status: 'failed', failure: check } : unavailable;
        }
      } finally {
        await response.body?.cancel();
      }
    }
    return await current() ? { status: 'passed', failure: null } : unavailable;
  } catch {
    // Transport and body errors can contain credentials or App-controlled data.
    return unavailable;
  }
}
