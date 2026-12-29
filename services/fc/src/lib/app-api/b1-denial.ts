import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBindingRevision } from '../app-environments/access.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';
import type { WithdrawalProbes } from './scoped-withdrawal.js';
import { isInternalApiRoute } from './stage-one.js';

type Challenge = {
  edgeId: string; gatewayEnvironmentId: string; gatewayGeneration: string; jobId: string;
  requestId: string; snapshotHash: string; gatewayHost: string; callerReservationId: string;
  callerAppId: string; callerAppEnvironmentId: string; targetAppId: string; targetAppEnvironmentId: string;
  method: string; path: string;
};
type Request = { nonce: string; proxyId: string; challenge: Challenge };
type Observation = Request & { status: number; upstreamHits: number };
export type B1DenialProbes = Pick<WithdrawalProbes, 'members'> & {
  inspectDenial(request: Request, signal: AbortSignal): Promise<Observation>;
};

export function assertDenialChallenge(c: Challenge, gateway: string) {
  const ids = ['edgeId', 'gatewayEnvironmentId', 'jobId', 'requestId', 'callerReservationId',
    'callerAppId', 'callerAppEnvironmentId', 'targetAppId', 'targetAppEnvironmentId'] as const;
  for (const key of ids) assertUuid(c[key]);
  if (Object.keys(c).length !== ids.length + 5 ||
      c.gatewayEnvironmentId !== gateway || !isBindingRevision(c.gatewayGeneration) ||
      typeof c.snapshotHash !== 'string' || !/^[0-9a-f]{64}$/.test(c.snapshotHash) ||
      typeof c.gatewayHost !== 'string' || c.gatewayHost.length > 253 ||
      !/^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/.test(c.gatewayHost) ||
      typeof c.method !== 'string' || typeof c.path !== 'string' || !isInternalApiRoute(c.method,c.path))
    throw Error('Invalid denial challenge');
}

// Probe an isolated proxy using the previous credential and route. A status
// from a business backend, stale inventory or a partial result is not proof.
export function createB1DenialController(rpc: ServiceRpc, gateway: string, probes: B1DenialProbes) {
  async function inventory(signal: AbortSignal) {
    const { revision, proxyIds } = await probes.members(gateway, signal);
    if (typeof revision !== 'string' || !revision.trim() || !Array.isArray(proxyIds) || !proxyIds.length ||
        proxyIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(proxyIds).size !== proxyIds.length)
      throw Error('Invalid proxy inventory');
    return { revision, proxyIds: [...proxyIds].sort() };
  }

  async function observe(challenge: Challenge) {
    assertDenialChallenge(challenge, gateway);
    const signal = AbortSignal.timeout(15000);
    const before = await inventory(signal);
    const observations: Observation[] = [];
    for (const proxyId of before.proxyIds) {
      signal.throwIfAborted();
      const nonce = randomUUID();
      const result = await probes.inspectDenial({ proxyId, nonce, challenge: structuredClone(challenge) }, signal);
      if (![401, 403, 404].includes(result.status) || !isDeepStrictEqual(result,
        { proxyId, nonce, challenge, status: result.status, upstreamHits: 0 })) return false;
      observations.push(structuredClone(result));
    }
    if (!isDeepStrictEqual(before, await inventory(signal))) return false;
    signal.throwIfAborted();
    return await rpc('app_api_b1_confirm_denial', {
      p_challenge: challenge, p_members: before, p_observations: observations,
    }) === true;
  }

  return {
    async runOnce() {
      const rows = await rpc('app_api_b1_denial_challenges', { p_gateway: gateway, p_edge: null });
      if (!Array.isArray(rows)) throw Error('Invalid denial inventory');
      // A slow replica or a retired credential must not suppress other edges.
      let confirmed = 0;
      for (const row of rows) if (await observe(row).catch(() => false)) confirmed++;
      return confirmed;
    },
  };
}
