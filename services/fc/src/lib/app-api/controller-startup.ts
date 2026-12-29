import { randomUUID } from 'node:crypto';
import { makeControllerRpc } from '../supabase-repo/app-api-controller.js';
import { readApigConfig, runApigOnce } from './apig-controller.js';
import { createKongDrain, startDirectKongRuntime } from './direct-kong-runtime.js';
import type { ServiceRpc } from './runtime-types.js';

/** Validate both selectors before starting either loop. Different gateway
 * environments may coexist during migration. Never fail over between them. */
export function startAppApiControllers(env: NodeJS.ProcessEnv = process.env, rpc?: ServiceRpc) {
  const config = readApigConfig(env);
  const stopKong = startDirectKongRuntime(env);
  if (!config) return stopKong;

  const drain = createKongDrain();
  const owner = randomUUID();
  const shutdown = new AbortController();
  drain.schedule(async () => {
    await runApigOnce({ config, rpc: rpc ?? makeControllerRpc(), owner, env, signal: shutdown.signal });
  }, 2_000, '[fc] APIG reconciliation unconfirmed');
  return async () => {
    shutdown.abort();
    await Promise.all([drain.stop(), stopKong?.()]);
  };
}
