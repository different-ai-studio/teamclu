import type { ScopedDeployment } from './deploy-receipt.js';
import { scopedProviderJwks, type ScopedProvider } from './scoped-key-jobs.js';
import { randomUUID, verify } from 'node:crypto';
import type { FunctionDeployEvidence } from '../app-platform/index.js';
import { isDeepStrictEqual } from 'node:util';
import { infraEnv } from '../app-platform/infra.js';
import { readFunctionNamingMode, resolveAppFunctionName } from '../apps-function-identity.js';
import { privateFcTriggerUrl, signOriginToken, usesPrivateFcOrigin, type OriginAuthConfig, type OriginTarget } from '../apps-origin-auth.js';
import { validateAppOrigin, verifyPrivateDeployment } from '../provisioning/app-runtime-info.js';
import { refreshTargets } from './kong-registry.js';
import { DEV_KONG_ADMIN_ORIGIN } from './direct-kong-admin.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { APP_INTERNAL_JWT_ISSUER, APP_INTERNAL_JWT_HEADER, assertUuid, type ServiceRpc } from './runtime-types.js';
import type { StageOneManagementConfig } from './stage-one.js';

type Candidate = PublicKeyMetadata & FunctionDeployEvidence & {
  version: number;
  guardStatus: 'unverified' | 'risk_accepted' | 'probe_passed';
  attemptId: string | null;
  fcEndpoint: string | null;
  fcRegion: string | null;
  appRevision: string | null;
  functionName: string | null;
  functionNamingMode: string;
  appCode: string | null;
  slug: string;
  infraProfile: string | null;
};
type Dependencies = {
  send: typeof fetch;
  fetchOrigin: typeof fetch;
  verifyOrigin: typeof verifyPrivateDeployment;
  originConfig(target: OriginTarget, profile: string | null): OriginAuthConfig;
  now(): number;
};
type ReadinessResult = {
  thumbprint: string;
  guardStatus: Candidate['guardStatus'];
  errorCode: 'projection_pending' | 'key_mismatch' | 'origin_unreachable' | 'guard_unverified' | null;
};

async function smallJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const bytes = Buffer.alloc(4096);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) throw Error('Oversized proof');
      bytes.set(value, length);
      length += value.length;
    }
  } finally { await reader.cancel(); }
  try { return JSON.parse(bytes.toString('utf8', 0, length)); } catch { return null; }
}

async function proveKey(binding: Candidate, signal: AbortSignal, send: typeof fetch) {
  const challenge = randomUUID();
  const { environmentId, appId, publicKeyPem } = binding;
  const response = await send(DEV_KONG_ADMIN_ORIGIN + '/teamclu/signing-proof', {
    method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId, targetAppId: appId, challenge }),
  });
  if (response.status !== 200 || response.redirected) return 'projection_pending';
  const proof = await smallJson(response);
  const message = ['teamclu-kong-proof-v1', environmentId, appId, challenge].join('\n');
  if (typeof proof?.signature !== 'string' || Object.keys(proof).length !== 1 ||
      Buffer.from(proof.signature, 'base64url').toString('base64url') !== proof.signature ||
      !verify('sha256', Buffer.from(message), publicKeyPem, Buffer.from(proof.signature, 'base64url'))) return 'key_mismatch';
  return null;
}

async function verifyGuard(binding: Candidate, thumbprint: string, jwks: string, deps: Dependencies, signal: AbortSignal): Promise<ReadinessResult> {
  const { appId, slug, appCode, functionName, infraProfile, appRevision } = binding;
  const endpoint = privateFcTriggerUrl(binding.fcEndpoint, 'cn-hangzhou');
  const target = { appId, slug, appCode, functionNamingMode: readFunctionNamingMode(binding.functionNamingMode), fcFunctionName: functionName };
  if (!endpoint || (binding.fcRegion != null && binding.fcRegion !== 'cn-hangzhou') ||
      !functionName || !/^[A-Za-z0-9_-]{1,128}$/.test(functionName) || resolveAppFunctionName(target) !== functionName ||
      !appRevision || !/^([a-f0-9]{40}|sha256:[a-f0-9]{64})$/.test(appRevision)) throw Error('Invalid origin');
  const config = deps.originConfig(target, infraProfile);
  await deps.verifyOrigin(endpoint, { ...target, fcFunctionName: functionName }, config, 'cn-hangzhou', infraProfile, binding, {
    TEAMCLU_INTERNAL_API_APP_ID: appId, TEAMCLU_INTERNAL_API_ISSUER: APP_INTERNAL_JWT_ISSUER,
    TEAMCLU_INTERNAL_API_JWKS: jwks, TEAMCLU_INTERNAL_API_DEPLOY_REVISION: appRevision,
    TEAMCLU_INTERNAL_API_BUILD_REVISION: appRevision,
  }, signal);
  signal.throwIfAborted();
  const token = await signOriginToken(config, target, new URL(endpoint).hostname);
  let probeStatus: number | undefined;
  for (const invalid of [false, true]) {
    const nonce = randomUUID();
    signal.throwIfAborted();
    const response = await deps.fetchOrigin(endpoint + '/internal/api/v1/teamclu-readiness', {
      method: 'GET', signal, redirect: 'error', headers: {
        'X-TeamClu-Origin-Authorization': 'Bearer ' + token, 'X-TeamClu-Readiness-Nonce': nonce,
        ...(invalid && { [APP_INTERNAL_JWT_HEADER]: 'invalid' }),
      },
    });
    if (response.redirected || response.status >= 500 || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw Error('Origin unavailable');
    }
    const metadata = await smallJson(response);
    // Explicitly contradictory evidence cannot be waived as an absent guard.
    if ((metadata?.thumbprint != null && metadata.thumbprint !== thumbprint) ||
        (metadata?.appId != null && metadata.appId !== appId) ||
        (metadata?.revision != null && metadata.revision !== appRevision) ||
        (metadata?.nonce != null && metadata.nonce !== nonce)) {
      return { thumbprint, guardStatus: 'unverified', errorCode: 'key_mismatch' };
    }
    const denied = response.status === 401 || response.status === 403;
    if (denied && !isDeepStrictEqual(metadata, { appId, nonce, revision: appRevision, thumbprint })) {
      throw Error('Cannot attribute denial to provider guard');
    }
    // Only consistent success or missing-path responses can indicate no guard.
    // Throttling, malformed requests and native auth failures are never waivable.
    if (!denied && response.status !== 200 && response.status !== 404) throw Error('Unexpected origin response');
    const status = denied ? 401 : response.status;
    if (probeStatus !== undefined && status !== probeStatus) throw Error('Inconsistent guard response');
    probeStatus = status;
  }
  if (probeStatus === 401) return { thumbprint, guardStatus: 'probe_passed', errorCode: null };
  return binding.guardStatus === 'risk_accepted'
    ? { thumbprint, guardStatus: 'risk_accepted', errorCode: null }
    : { thumbprint, guardStatus: 'unverified', errorCode: 'guard_unverified' };
}

export async function verifyProvider(binding: Candidate, signal: AbortSignal, deps: Dependencies): Promise<ReadinessResult> {
  const { environmentId, teamId, appId, keyId, revision, publicKeyPem } = binding;
  const { thumbprint, jwks } = validatePublicKeyMetadata({ environmentId, teamId, appId, keyId, revision, publicKeyPem });
  const result = { thumbprint, guardStatus: 'unverified' as const };
  const errorCode = await proveKey(binding, signal, deps.send).catch(() => 'projection_pending' as const);
  if (errorCode || binding.attemptId === null) return { ...result, errorCode };
  assertUuid(binding.attemptId);
  try { return await verifyGuard(binding, thumbprint, JSON.stringify(jwks), deps, signal); }
  catch { return { ...result, errorCode: 'origin_unreachable' }; }
}

/** SQL owns the receipt, attempt, scope and projection deadline. Local backoff is disposable. */
export function createProviderReadiness(config: StageOneManagementConfig, rpc: ServiceRpc, send: typeof fetch,
  overrides: Partial<Omit<Dependencies, 'send'>> = {}) {
  const { environmentId } = config;
  if (!config.defaultAccess && (!config.appAllowlist?.size || !config.teamAllowlist?.size)) throw Error('Missing registry scope');
  const appAllowlist = new Set(config.appAllowlist);
  const teamAllowlist = new Set(config.teamAllowlist);
  const deps: Dependencies = {
    send, fetchOrigin: fetch, verifyOrigin: verifyPrivateDeployment, now: Date.now,
    originConfig(target, profile) {
      if (!usesPrivateFcOrigin(infraEnv(profile))) throw Error('Private FC origin required');
      return validateAppOrigin(target, profile).config;
    },
    ...overrides,
  };
  const retry = new Map<string, { at: number; delay: number }>();
  return async function runOnce() {
    const rows = config.defaultAccess
      ? await rpc('app_api_default_readiness_candidates', { p_environment_id: environmentId })
      : await rpc('app_api_readiness_candidates', {
          p_environment_id: environmentId, p_app_allowlist: [...appAllowlist], p_team_allowlist: [...teamAllowlist],
        });
    if (!Array.isArray(rows)) throw Error('Invalid readiness candidates');
    const active = new Set<string>();
    async function check(row: Candidate) {
      assertUuid(row.appId);
      assertUuid(row.teamId);
      if ((row.environmentId !== undefined && row.environmentId !== environmentId) ||
          (!config.defaultAccess && (!appAllowlist.has(row.appId) || !teamAllowlist.has(row.teamId))) ||
          !Number.isSafeInteger(row.version) || row.version < 1) throw Error('Invalid readiness scope');
      const id = [row.teamId, row.appId, row.attemptId, row.guardStatus].join('/');
      active.add(id);
      const previous = retry.get(id);
      if (previous && previous.at > deps.now()) return;
      const result = await verifyProvider({ ...row, environmentId }, AbortSignal.timeout(15000), deps);
      await rpc('app_api_confirm_provider_ready', {
        p_environment_id: environmentId, p_app_id: row.appId, p_team_id: row.teamId, p_key_id: row.keyId,
        p_revision: row.revision, p_thumbprint: result.thumbprint, p_attempt_id: row.attemptId, p_version: row.version,
        p_guard_status: result.guardStatus, p_error_code: result.errorCode, p_fc_endpoint: row.fcEndpoint,
        p_app_revision: row.appRevision, p_function_name: row.functionName,
      });
      if (result.errorCode) {
        const delay = Math.min(30000, 2 * (previous?.delay ?? 1000));
        retry.set(id, { at: deps.now() + delay, delay });
      } else retry.delete(id);
    }
    try { await refreshTargets(rows, check); }
    catch { throw Error('Provider readiness unavailable'); }
    finally { for (const id of retry.keys()) if (!active.has(id)) retry.delete(id); }
  };
}


type ScopedObservation = {
  attemptId:string; keyId:string; pluginVersion:number; mountedThumbprint:string|null;
  signedProbe: {
    appId:string; appEnvironmentId:string; gatewayEnvironmentId:string; reservationId:string;
    attemptId:string; revision:string; keyId:string; nonce:string; thumbprint:string; verified:boolean;
  }; status:number; body:unknown;
};

/** Combine independent observations from trusted workers. A negative App
 * readiness response alone never demonstrates that Kong can sign. */
export function scopedProviderReady(deployment:ScopedDeployment, provider:ScopedProvider,
  nonce:string, observed:ScopedObservation):boolean {
  try {
    assertUuid(nonce);
    assertUuid(deployment.attemptId);
    scopedProviderJwks(provider);
    const {appId,appEnvironmentId,teamId,revision} = deployment;
    const {binding,key} = provider;
    const proof = {appId,appEnvironmentId,gatewayEnvironmentId:binding.gatewayEnvironmentId,
      attemptId:deployment.attemptId, revision,nonce,thumbprint:key.thumbprint};
    return binding.teamId===teamId && binding.appId===appId && binding.appEnvironmentId===appEnvironmentId &&
      typeof revision==='string' && !!revision.trim() && observed.attemptId===deployment.attemptId &&
      observed.pluginVersion===2 && observed.keyId===key.keyId && isDeepStrictEqual(observed.signedProbe,
        {...proof,reservationId:binding.reservationId,keyId:key.keyId,verified:true}) &&
      observed.mountedThumbprint===key.thumbprint && observed.status===401 &&
      isDeepStrictEqual(observed.body,proof);
  } catch { return false; }
}
