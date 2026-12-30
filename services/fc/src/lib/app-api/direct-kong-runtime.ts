import { createB1DenialController } from './b1-denial.js';
import { createB1Readback } from './b1-serving-runtime.js';
import { resolveAppPlatform } from '../app-platform/index.js';
import { createScopedOriginRefresh } from './scoped-origin-refresh.js';
import { createScopedEvidence } from './scoped-evidence.js';
import {createScopedWithdrawalController,type WithdrawalProbes} from './scoped-withdrawal.js';
import { createScopedObserver, type ScopedObserverDependencies } from './scoped-observer.js';
import { createProviderReadiness } from './provider-readiness.js';
import { loadRegistry, refreshTargets, type RegistryTarget } from './kong-registry.js';
import type { ServiceRpc } from './runtime-types.js';
import { randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { infraEnv } from '../app-platform/infra.js';
import { signOriginToken, usesPrivateFcOrigin, type OriginAuthConfig, type OriginTarget } from '../apps-origin-auth.js';
import { validateAppOrigin, verifyAppPrivateOrigin } from '../provisioning/app-runtime-info.js';
import { makeKongControllerRpc, readDirectKongDeployment } from '../supabase-repo/app-api-kong-controller.js';
import { createDirectKongReader, createDirectKongAdmin, createDirectKongFetch, DEV_KONG_ADMIN_ORIGIN, type KongMutationHooks } from './direct-kong-admin.js';
import { createDirectController } from './direct-kong-controller.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { readKongInventory } from './kong-snapshot.js';
import { readStageOneManagementConfig } from './stage-one.js';

// This transport is bound to Hangzhou dev. Only static mode uses the legacy pair.
const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const callerAppId = '2599f935-4f70-4090-9a2a-71fa42362699';
const legacyTarget = '3bfbd199-a447-4f56-888a-b5b838211225';
const legacyHost = 'a-gsfngsg-ngsaclkhth.cn-hangzhou-vpc.fcapp.run';
const legacyEndpoint = 'https://' + legacyHost;
type Deployment = NonNullable<Awaited<ReturnType<typeof readDirectKongDeployment>>>;

interface OriginDependencies {
  canRefresh(): Promise<boolean>;
  readDeployment(signal: AbortSignal): Promise<Deployment | null>;
  originConfig(deployment: Pick<Deployment,'profile'> & {target:OriginTarget}): OriginAuthConfig;
  verifyOrigin: typeof verifyAppPrivateOrigin;
  send: typeof fetch;
}

export function createOriginRefresh(deps: OriginDependencies, binding?: RegistryTarget, current?:()=>Promise<void>) {
  const targetAppId = binding?.targetAppId ?? legacyTarget;
  const endpoint = binding?.fcEndpoint ?? legacyEndpoint;
  const originHost = new URL(endpoint).hostname;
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
    const signal = AbortSignal.timeout(binding ? 12000 : 20000);
    const deployment = await deps.readDeployment(signal);
    if (!deployment && !expected) return;
    if (!deployment || deployment.endpoint !== endpoint || deployment.target.appId !== targetAppId ||
        deployment.key.environmentId !== environmentId || deployment.key.appId !== targetAppId ||
        (expected && !isDeepStrictEqual(expected, [deployment.key]))) throw Error('Kong origin binding rejected');
    const { key, target, profile } = deployment;
    const metadata = validatePublicKeyMetadata(key);
    if (binding && (binding.attemptId !== deployment.attemptId || binding.teamId !== key.teamId ||
        binding.thumbprint !== metadata.thumbprint || binding.keyId !== key.keyId)) throw Error('Stale origin binding');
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
    if (!expected && !(await Promise.race([deps.canRefresh(), once(signal, 'abort')]))) return;
    signal.throwIfAborted();
    const issued = performance.now();
    const token = await signOriginToken(config, target, originHost);
    if (expected && current) await Promise.race([current(), once(signal, 'abort')]);
    signal.throwIfAborted();
    const result = await post('origin-token', { originHost, token, ...(binding && {attemptId:binding.attemptId}) }, signal);
    if (!isDeepStrictEqual(result, { ok: true })) throw Error('Kong origin upload rejected');
    return issued;
  };
}

// The earliest token drives the whole cohort. Waiting for each target's
// individual due tick could queue it behind a full round already in progress.
// 20s + a 2s tick + two 5s registry reads + two 12s waves < the 60s JWT TTL.
export function createRegistryRenewal(now = () => performance.now()) {
  const deadlines = new Map<string, number>();
  return async function renew<T extends Pick<RegistryTarget, 'targetAppId' | 'attemptId'>>(
    targets: T[], refresh: (target: T) => Promise<number | undefined>,
  ) {
    const key = (target: T) => target.targetAppId + '/' + target.attemptId;
    const active = new Set(targets.map(key));
    for (const id of deadlines.keys()) if (!active.has(id)) deadlines.delete(id);
    const due = (target: T) => deadlines.get(key(target)) ?? 0;
    const ordered = [...targets].sort((a, b) => due(a) - due(b));
    if (!ordered.length || due(ordered[0]) > now()) return;
    await refreshTargets(ordered, async target => {
      const issued = await refresh(target);
      if (issued !== undefined) deadlines.set(key(target), issued + 20000);
      else deadlines.delete(key(target));
    });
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

export function startDirectKongRuntime(env: NodeJS.ProcessEnv = process.env, scoped?: ScopedObserverDependencies, probes?: WithdrawalProbes) {
  if ((env.APP_API_STAGE_ONE_PUBLISHER_ENABLED ?? 'false') !== 'false') throw Error('Invalid direct Kong configuration');
  if (env.APP_API_DIRECT_KONG_ENABLED === undefined || env.APP_API_DIRECT_KONG_ENABLED === 'false') return null;
  const management = readStageOneManagementConfig(env);
  const allowed = management?.appAllowlist;
  const dynamic = management?.defaultAccess || !!management?.teamAllowlist;
  const targetAppId = legacyTarget;
  if (env.APP_API_DIRECT_KONG_ENABLED !== 'true' || management?.environmentId !== environmentId ||
      (!management.defaultAccess && !allowed?.size) || (!dynamic && (allowed?.size !== 2 || !allowed.has(callerAppId) || !allowed.has(targetAppId))) ||
      env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT !== undefined ||
      env.APP_API_DIRECT_KONG_ADMIN_ORIGIN !== DEV_KONG_ADMIN_ORIGIN) throw Error('Invalid direct Kong configuration');
  const inventory = dynamic ? null : readKongInventory(env, environmentId);
  if (inventory && (inventory.size !== 1 || inventory.get(targetAppId)?.upstreamOrigin !== legacyEndpoint)) {
    throw Error('Invalid direct Kong inventory configuration');
  }
  // Once configured, disabling B1 must not fall back to the pre-B1 observer.
  // Keep the direct worker and withdrawal discovery alive during a drain.
  const b1Configured = env.APP_API_B1_ENABLED !== undefined || env.APP_API_B1_DATABASE_URL !== undefined;
  // Keep old denial discovery alive during APIG cutover, even after grant
  // admission pauses. Do not change the deployment observer for other Apps.
  const checkDenials = b1Configured || env.APP_API_APIG_CONFIG !== undefined;
  const shutdown = new AbortController();
  const drain = createKongDrain();
  const rpc: ServiceRpc = async (name, args) => {
      // Preserve completion of an admitted write or an already prepared ACK.
      if (name !== 'app_api_stage_one_publisher_end' &&
          name !== 'app_api_stage_one_publisher_finish' && name !== 'app_api_stage_one_publisher_direct_finish' && name !== 'app_api_finish_scoped_projection') {
        drain.assertRunning();
      }
      return makeKongControllerRpc()(name, args);
  };
  let denials: ReturnType<typeof createB1DenialController> | undefined;
  if (env.APP_API_SCOPED_EVIDENCE_TOKEN !== undefined) {
    if (!management.defaultAccess) throw Error('Invalid scoped evidence configuration');
    const evidence = createScopedEvidence(environmentId, env.APP_API_SCOPED_EVIDENCE_TOKEN, shutdown.signal,
      checkDenials ? async nonce => await rpc('app_api_b1_claim_nonce', { p_nonce: nonce }) === true : undefined);
    probes = evidence.probes;
    if (checkDenials) denials = createB1DenialController(rpc, environmentId, evidence.probes);
    scoped = b1Configured
      ? { ...evidence.scoped, readDeployment: createB1Readback(rpc, env, shutdown.signal) }
      : evidence.scoped;
  }
  if (env.APP_API_SCOPED_KONG_ENABLED==='true' && (!scoped || !probes || !management.defaultAccess)) {
    throw Error('Scoped observer required');
  }
  const transport = { origin: DEV_KONG_ADMIN_ORIGIN };
  const send = createDirectKongFetch(transport);
  const shared: OriginDependencies = {
    send(input, init) {
      drain.assertRunning();
      return send(input, init);
    },
    async canRefresh() {
      return await makeKongControllerRpc()('app_api_stage_one_publisher_can_refresh', {
        p_environment_id: environmentId, p_target_app_id: targetAppId, p_caller_app_id: callerAppId,
      }) === true;
    },
    readDeployment: signal => readDirectKongDeployment(environmentId, targetAppId, callerAppId, signal),
    originConfig({ target, profile }) {
      if (!usesPrivateFcOrigin(infraEnv(profile))) throw Error('Private FC origin required');
      return validateAppOrigin(target, profile).config;
    },
    verifyOrigin: verifyAppPrivateOrigin,
  };
  const refreshStatic = createOriginRefresh(shared);
  const refresh = async (keys?: PublicKeyMetadata[]) => { await refreshStatic(keys); };
  const renew = createRegistryRenewal();
  async function refreshRegistry(keys?:PublicKeyMetadata[], prepared?:Map<string,RegistryTarget>, current?:()=>Promise<void>) {
    const targets = prepared ?? await loadRegistry(management!, null, rpc);
    async function refreshTarget(target: RegistryTarget) {
      const expected = keys?.filter(key=>key.appId===target.targetAppId);
      if (expected && expected.length!==1) throw Error('Missing target key');
      const refreshOne = createOriginRefresh({
        ...shared,
        readDeployment: signal => readDirectKongDeployment(environmentId,target.targetAppId,
          target.callerAppIds[0],signal,undefined,target),
        canRefresh: async () => await rpc('app_api_registry_can_refresh',{
          p_environment_id:environmentId,p_target_app_id:target.targetAppId,
          p_attempt_id:target.attemptId,p_fc_endpoint:target.fcEndpoint,
          p_app_code:target.appCode,p_caller_app_ids:target.callerAppIds,
        }) === true,
      },target,current);
      return refreshOne(expected);
    }
    const cohort = [...targets.values()];
    if (prepared) await refreshTargets(cohort, async target => { await refreshTarget(target); });
    else await renew(cohort, refreshTarget);
  }
  const scopedOrigins = env.APP_API_SCOPED_KONG_ENABLED==='true' && !management.disabled
    ? createScopedOriginRefresh(environmentId,{
      rpc, send:shared.send,
      originConfig:shared.originConfig,
      async verifyOrigin(endpoint,target,config,profile,signal) {
        const {platform}=resolveAppPlatform(profile);
        if (!platform || platform.region!=='cn-hangzhou') throw Error('Private FC unavailable');
        // A deployment may replace the function without changing its name.
        // Perform a fresh GetTrigger, bypassing the proxy's positive cache.
        const ops=platform.compute.ops({region:platform.region,originAuth:config});
        if (await ops.readPrivateOrigin(target.fcFunctionName,target,signal)!==endpoint)
          throw Error('Private FC mismatch');
      },
    }) : null;
  const controller = createDirectController(env, {
    prepareOrigins: scopedOrigins?.prepare,
    rpc,
    reader: () => createDirectKongReader(environmentId,transport),
    scoped: scoped && createScopedObserver(scoped,env),
    admin: hooks => createDirectKongAdmin(environmentId, drain.guard(hooks), transport),
    checkKeys: dynamic ? refreshRegistry : refresh,
  })!;
  if (scopedOrigins) drain.schedule(scopedOrigins.renew,2000,'[fc] scoped FC origin refresh unavailable');
  if (dynamic && !management.disabled) {
    const readiness = createProviderReadiness(management,rpc,shared.send);
    drain.schedule(readiness, 2000, '[fc] provider readiness unavailable');
  }
  const withdrawals=createScopedWithdrawalController({
    gatewayEnvironmentId:environmentId,rpc,probes,b1Configured,
    reader:()=>createDirectKongReader(environmentId,transport),
    report:event=>console.info('[fc] scoped withdrawal',event),
  });
  if (management.defaultAccess || probes) drain.schedule(withdrawals.runOnce, 2000, '[fc] scoped withdrawal unavailable');
  if (denials) drain.schedule(async () => { await denials.runOnce(); }, 2000, '[fc] denial evidence unavailable');
  drain.schedule(controller.runOnce, 2000, '[fc] direct Kong publication unavailable');
  if (!management.disabled) drain.schedule(dynamic ? refreshRegistry : refresh, dynamic ? 2000 : 25000, '[fc] private FC origin refresh unavailable');
  return () => {
    shutdown.abort();
    return drain.stop();
  };
}
