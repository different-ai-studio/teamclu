import { randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { infraEnv } from '../app-platform/infra.js';
import { signOriginToken, usesPrivateFcOrigin, type OriginAuthConfig } from '../apps-origin-auth.js';
import { validateAppOrigin, verifyAppPrivateOrigin } from '../provisioning/app-runtime-info.js';
import { makeStageOnePublisherRpc, readDirectKongDeployment } from '../supabase-repo/app-api-stage-one-publisher.js';
import { createDirectKongAdmin, createDirectKongFetch, DEV_KONG_ADMIN_ORIGIN, type KongMutationHooks } from './direct-kong-admin.js';
import { createDirectController } from './direct-kong-controller.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { readPublisherInventory } from './publisher-snapshot.js';
import { readStageOneManagementConfig } from './stage-one.js';

// This first rollout admits only the reviewed Hangzhou dev pair and native trigger.
const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const callerAppId = '2599f935-4f70-4090-9a2a-71fa42362699';
const targetAppId = '3bfbd199-a447-4f56-888a-b5b838211225';
const originHost = 'a-gsfngsg-ngsaclkhth.cn-hangzhou-vpc.fcapp.run';
const endpoint = 'https://' + originHost;
type Deployment = NonNullable<Awaited<ReturnType<typeof readDirectKongDeployment>>>;

interface OriginDependencies {
  canRefresh(): Promise<boolean>;
  readDeployment(signal: AbortSignal): Promise<Deployment | null>;
  originConfig(deployment: Deployment): OriginAuthConfig;
  verifyOrigin: typeof verifyAppPrivateOrigin;
  send: typeof fetch;
}

export function createOriginRefresh(deps: OriginDependencies) {
  async function post(path: string, fields: Record<string, string>, signal: AbortSignal) {
    const response = await deps.send(DEV_KONG_ADMIN_ORIGIN + '/teamclu/' + path, {
      method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ environmentId, targetAppId, ...fields }),
    });
    if (response.status !== 200 || response.redirected) throw Error('Kong origin control rejected');
    const data = await response.text();
    if (Buffer.byteLength(data) >= 4096) throw Error('Invalid Kong origin response');
    return JSON.parse(data);
  }

  return async function refresh(expected?: PublicKeyMetadata[]) {
    if (expected?.length === 0) return;
    const signal = AbortSignal.timeout(20000);
    const deployment = await deps.readDeployment(signal);
    if (!deployment && !expected) return;
    if (!deployment || deployment.endpoint !== endpoint || deployment.target.appId !== targetAppId ||
        deployment.key.environmentId !== environmentId || deployment.key.appId !== targetAppId ||
        (expected && !isDeepStrictEqual(expected, [deployment.key]))) throw Error('Kong origin binding rejected');
    const { key, target, profile } = deployment;
    validatePublicKeyMetadata(key);
    const config = deps.originConfig(deployment);
    // The shared provider verifier does not accept a signal. A stalled read must
    // neither hold the publication indefinitely nor resume signing after timeout.
    signal.throwIfAborted();
    await Promise.race([
      deps.verifyOrigin(endpoint, target, config, 'cn-hangzhou', profile),
      once(signal, 'abort'),
    ]);
    signal.throwIfAborted();
    const challenge = randomUUID();
    const proof = await post('signing-proof', { challenge }, signal);
    const message = ['teamclu-kong-proof-v1', environmentId, targetAppId, challenge].join('\n');
    if (typeof proof?.signature !== 'string' || Object.keys(proof).length !== 1 ||
        Buffer.from(proof.signature, 'base64url').toString('base64url') !== proof.signature ||
        !verify('sha256', Buffer.from(message), key.publicKeyPem, Buffer.from(proof.signature, 'base64url'))) {
      throw Error('Kong signing proof rejected');
    }
    // A grant, attempt or trigger can change during the provider and gateway round trips.
    if (!isDeepStrictEqual(deployment, await deps.readDeployment(signal))) throw Error('Stale Kong deployment');
    signal.throwIfAborted();
    // Pre-open runs under the publication fence after withdrawing old routes.
    // Background refresh additionally requires the exact acknowledged source.
    if (!expected && !(await deps.canRefresh())) return;
    signal.throwIfAborted();
    const token = await signOriginToken(config, target, originHost);
    const result = await post('origin-token', { originHost, token }, signal);
    if (!isDeepStrictEqual(result, { ok: true })) throw Error('Kong origin upload rejected');
  };
}

export function createKongDrain() {
  let stopping = false;
  const timers: NodeJS.Timeout[] = [];
  const active = new Set<Promise<void>>();
  function assertRunning() {
    if (stopping) throw Error('Kong runtime draining');
  }
  function schedule(task: () => Promise<void>, interval: number, failure: string) {
    let busy = false;
    function tick() {
      if (busy || stopping) return;
      busy = true;
      const pending = task().catch(() => {
        if (!stopping) console.error(failure);
      }).finally(() => {
        active.delete(pending);
        busy = false;
      });
      active.add(pending);
      return pending;
    }
    timers.push(setInterval(tick, interval).unref());
    void tick();
  }
  function guard(hooks: KongMutationHooks): KongMutationHooks {
    return {
      async beforeMutation() {
        assertRunning();
        await hooks.beforeMutation();
        // A confirmed begin may have crossed the signal. No HTTP request was
        // sent yet, so only this known-unused marker can safely be cleared.
        if (stopping) await hooks.afterMutation();
        assertRunning();
      },
      afterMutation: () => hooks.afterMutation(),
    };
  }
  async function stop() {
    stopping = true;
    timers.forEach(clearInterval);
    await Promise.all(active);
  }
  return { schedule, assertRunning, guard, stop };
}

export function createKongShutdown(
  stop: () => Promise<void>, close: () => Promise<void>, onTimeout: () => void, graceMs = 25000,
) {
  let draining: Promise<void> | undefined;
  return function shutdown() {
    if (!draining) {
      const deadline = setTimeout(onTimeout, graceMs);
      // Let unrelated hooks finish naturally after draining. Keep the hard
      // deadline only if something else still holds the event loop open.
      draining = Promise.all([stop(), close()]).then(() => { deadline.unref(); });
    }
    return draining;
  };
}

export function startDirectKongRuntime(env: NodeJS.ProcessEnv = process.env) {
  if (env.APP_API_DIRECT_KONG_ENABLED === undefined || env.APP_API_DIRECT_KONG_ENABLED === 'false') return null;
  const management = readStageOneManagementConfig(env);
  const allowed = management?.appAllowlist;
  if (env.APP_API_DIRECT_KONG_ENABLED !== 'true' || management?.environmentId !== environmentId ||
      allowed?.size !== 2 || !allowed.has(callerAppId) || !allowed.has(targetAppId) ||
      (env.APP_API_STAGE_ONE_PUBLISHER_ENABLED ?? 'false') !== 'false' ||
      env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT !== undefined ||
      env.APP_API_DIRECT_KONG_ADMIN_ORIGIN !== DEV_KONG_ADMIN_ORIGIN) throw Error('Invalid direct Kong configuration');
  const inventory = readPublisherInventory(env.APP_API_STAGE_ONE_PUBLISHER_INVENTORY, environmentId);
  if (inventory.size !== 1 || inventory.get(targetAppId)?.upstreamOrigin !== endpoint) {
    throw Error('Invalid direct Kong inventory configuration');
  }
  const directory = env.APP_API_DIRECT_KONG_TLS_DIR ?? '/run/secrets/kong-admin';
  const tls = {
    origin: DEV_KONG_ADMIN_ORIGIN, ca: readFileSync(join(directory, 'ca.crt')),
    cert: readFileSync(join(directory, 'tls.crt')), key: readFileSync(join(directory, 'tls.key')),
  };
  const drain = createKongDrain();
  const send = createDirectKongFetch(tls);
  const refresh = createOriginRefresh({
    send(input, init) {
      drain.assertRunning();
      return send(input, init);
    },
    async canRefresh() {
      return await makeStageOnePublisherRpc()('app_api_stage_one_publisher_can_refresh', {
        p_environment_id: environmentId, p_target_app_id: targetAppId, p_caller_app_id: callerAppId,
      }) === true;
    },
    readDeployment: signal => readDirectKongDeployment(environmentId, targetAppId, callerAppId, signal),
    originConfig({ target, profile }) {
      if (!usesPrivateFcOrigin(infraEnv(profile))) throw Error('Private FC origin required');
      return validateAppOrigin(target, profile).config;
    },
    verifyOrigin: verifyAppPrivateOrigin,
  });
  const controller = createDirectController(env, {
    rpc: async (name, args) => {
      // Preserve completion of an admitted write or an already prepared ACK.
      if (name !== 'app_api_stage_one_publisher_end' && name !== 'app_api_stage_one_publisher_finish') {
        drain.assertRunning();
      }
      return makeStageOnePublisherRpc()(name, args);
    },
    admin: hooks => createDirectKongAdmin(environmentId, drain.guard(hooks), tls),
    checkKeys: refresh,
  })!;
  drain.schedule(controller.runOnce, 2000, '[fc] direct Kong publication unavailable');
  drain.schedule(refresh, 25000, '[fc] private FC origin refresh unavailable');
  return drain.stop;
}
