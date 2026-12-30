import type { ApigCall } from './apig-client.js';
import { runOriginAcceptance, verifyApigDeployment } from '../app-environments/apig.js';
import { runApigRetirement } from './apig-retirement.js';
import { randomUUID } from 'node:crypto';
import { makeControllerRpc } from '../supabase-repo/app-api-controller.js';
import { readApigConfig, runApigOnce } from './apig-controller.js';
import { createControllerDrain } from './controller-drain.js';
import type { ServiceRpc } from './runtime-types.js';

export function startAppApiControllers(env: NodeJS.ProcessEnv = process.env, rpc?: ServiceRpc, call?: ApigCall) {
  const config = readApigConfig(env);
  // A stale deployment must not silently accept new work for a retired controller.
  if ((env.APP_API_STAGE_ONE_PUBLISHER_ENABLED ?? 'false') !== 'false' ||
      (env.APP_API_DIRECT_KONG_ENABLED ?? 'false') !== 'false') {
    throw Error('The internal Kong controller is retired');
  }
  if (!config) return null;

  const drain = createControllerDrain();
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
    await drain.stop();
  };
}
