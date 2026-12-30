import type { ApigCall } from './apig-client.js';
import { runOriginAcceptance, verifyApigDeployment } from '../app-environments/apig.js';
import { runApigRetirement } from './apig-retirement.js';
import { randomUUID } from 'node:crypto';
import { makeControllerRpc } from '../supabase-repo/app-api-controller.js';
import { readApigConfig, runApigOnce } from './apig-controller.js';
import { createKongDrain, startDirectKongRuntime } from './direct-kong-runtime.js';
import type { ServiceRpc } from './runtime-types.js';

/** Validate both selectors before starting either loop. Different gateway
 * environments may coexist during migration. Never fail over between them. */
export function startAppApiControllers(env: NodeJS.ProcessEnv = process.env, rpc?: ServiceRpc, call?: ApigCall) {
  const config = readApigConfig(env);
  const stopKong = startDirectKongRuntime(env);
  if (!config) return stopKong;

  const drain = createKongDrain();
  const owner = randomUUID();
  const shutdown = new AbortController();
  drain.schedule(async () => {
    await runApigOnce({ config, call, rpc: rpc ?? makeControllerRpc(), owner, env, signal: shutdown.signal });
  }, 2_000, '[fc] APIG reconciliation unconfirmed');
  // The DNS queue is distinct even during rollback. Revocations must
  // continue when admission is closed and no Origin Key can be read.
  drain.schedule(async () => {
    await runApigOnce({ config, call, rpc: rpc ?? makeControllerRpc(), owner, env, signal: shutdown.signal, dns: true });
  }, 2_000, '[fc] APIG origin reconciliation unconfirmed');
  drain.schedule(async () => {
    await runApigRetirement({ config, call, rpc: rpc ?? makeControllerRpc(), env, signal: shutdown.signal });
  }, 5_000, '[fc] APIG retirement unconfirmed');
  if (env.APP_API_APIG_ADMISSION_ENABLED === 'true') drain.schedule(async () => {
    await runOriginAcceptance(rpc ?? makeControllerRpc(), env, shutdown.signal);
  }, 5_000, '[fc] origin acceptance unconfirmed');
  // Existing FC3 bindings only. Never use the old qualifier as an origin pin.
  if (env.APP_API_APIG_VERSIONS !== undefined) drain.schedule(async () => {
    await verifyApigDeployment(rpc ?? makeControllerRpc(), env, shutdown.signal);
  }, 30_000, '[fc] APIG deployment unverified');
  return async () => {
    shutdown.abort();
    await Promise.all([drain.stop(), stopKong?.()]);
  };
}
