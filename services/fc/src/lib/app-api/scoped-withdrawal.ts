import { withdrawalScope, createB1AckReader, settleB1Withdrawal } from './b1-withdrawal.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBindingRevision } from '../app-environments/access.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';
import type { KongPublicationAdmin } from './kong-publication.js';
import { verifyScopedWithdrawal, type ScopedWithdrawalBinding } from './scoped-admin-withdrawal.js';

type Challenge = ScopedWithdrawalBinding & {
  operationId: string;
  requestId: string;
  teamId: string;
  generation: string;
  bindingRevision: string;
  version: number;
  gatewayGeneration: string;
  snapshotHash: string | null;
  jobId: string | null;
  kind: 'identity' | 'pendingKey';
  suspendedAt: string;
  removalRequestedAt: string | null;
  removedAt: string | null;
};
type Probe = { proxyId: string; nonce: string; challenge: Challenge };
type Members = { revision: string; proxyIds: string[] };
// Only an authenticated, independent inventory and direct per-replica observations
// qualify. The Admin API cannot attest to proxy cache or mounted volume state.
export interface WithdrawalProbes {
  members(gateway: string, signal: AbortSignal): Promise<Members>;
  inspect(
    input: Probe,
    signal: AbortSignal,
  ): Promise<
    Probe & {
      references: number;
      newRequestsDenied: boolean;
      canSign: boolean;
      mounted: boolean;
      cacheDrained: boolean;
    }
  >;
}

function timestamp(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export async function withdrawalChallenges(
  rpc: ServiceRpc,
  gateway: string,
  op: string | null,
  generation?: string,
) {
  const rows = await rpc('app_api_scoped_withdrawal_challenges', { gateway, op });
  if (!Array.isArray(rows)) throw Error('Missing withdrawal scope');
  const seen = new Set<string>();
  for (const c of rows) {
    for (const id of [c.operationId, c.teamId, c.requestId, c.appId, c.appEnvironmentId, c.reservationId])
      assertUuid(id);
    if (c.jobId !== null) assertUuid(c.jobId);
    if (
      c.gatewayEnvironmentId !== gateway ||
      (op !== null && c.operationId !== op) ||
      seen.has(c.requestId) ||
      (generation !== undefined && c.gatewayGeneration !== generation) ||
      ![c.generation, c.gatewayGeneration, c.bindingRevision].every(isBindingRevision) ||
      c.revision !== 1 ||
      !Number.isSafeInteger(c.version) ||
      c.version < 1 ||
      (c.snapshotHash !== null &&
        (typeof c.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(c.snapshotHash))) ||
      !timestamp(c.suspendedAt) ||
      (c.removalRequestedAt !== null && !timestamp(c.removalRequestedAt)) ||
      (c.removedAt !== null && (!c.removalRequestedAt || !timestamp(c.removedAt))) ||
      (c.kind === 'pendingKey'
        ? c.role !== 'provider' || !c.jobId || c.thumbprint !== null
        : c.kind !== 'identity' || (c.role === 'provider' && !c.thumbprint))
    )
      throw Error('Invalid withdrawal scope');
    seen.add(c.requestId);
  }
  return rows as Challenge[];
}

async function verifyProxies(probes: WithdrawalProbes, c: Challenge, signal: AbortSignal) {
  async function inventory() {
    const { revision, proxyIds } = await probes.members(c.gatewayEnvironmentId, signal);
    if (
      typeof revision !== 'string' ||
      !revision.trim() ||
      !Array.isArray(proxyIds) ||
      !proxyIds.length ||
      !proxyIds.every((id) => typeof id === 'string' && id.trim()) ||
      new Set(proxyIds).size !== proxyIds.length
    )
      throw Error('Incomplete proxy inventory');
    return { revision, proxyIds: [...proxyIds].sort() };
  }
  const before = await inventory();
  for (const proxyId of before.proxyIds) {
    signal.throwIfAborted();
    const nonce = randomUUID();
    const result = await probes.inspect({ proxyId, nonce, challenge: structuredClone(c) }, signal);
    if (
      result.proxyId !== proxyId ||
      result.nonce !== nonce ||
      !isDeepStrictEqual(result.challenge, c) ||
      result.references !== 0 ||
      result.newRequestsDenied !== true ||
      result.canSign !== false ||
      (c.role === 'provider' &&
        c.removedAt !== null &&
        (result.mounted !== false || result.cacheDrained !== true))
    )
      throw Error('Withdrawal not observed');
  }
  if (!isDeepStrictEqual(before, await inventory())) throw Error('Proxy inventory changed');
}

type Dependencies = {
  b1Configured?: boolean;
  gatewayEnvironmentId: string;
  rpc: ServiceRpc;
  reader: () => KongPublicationAdmin;
  probes?: WithdrawalProbes;
  report: (event: Record<string, unknown>) => void;
};
export function createScopedWithdrawalController({
  gatewayEnvironmentId: gateway,
  b1Configured = false,
  rpc,
  reader,
  probes,
  report,
}: Dependencies) {
  assertUuid(gateway);
  async function reconcileWithdrawal(operationId: string, gatewayEnvironmentId: string): Promise<number> {
    assertUuid(operationId);
    if (gatewayEnvironmentId !== gateway) throw Error('Wrong gateway');
    let count = 0;
    const processed = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      let stage = 'challenges';
      try {
        const rows = await withdrawalChallenges(rpc, gateway, operationId);
        let retry = false;
        for (const c of rows) {
          if (processed.has(c.requestId)) continue;
          const id = c.requestId.slice(0, 8);
          try {
            stage = 'publication';
            if (!c.snapshotHash || (c.removalRequestedAt && !c.removedAt)) {
              report({ id, stage: c.snapshotHash ? 'writer' : stage });
              continue;
            }
            const observed_at = new Date().toISOString();
            stage = 'admin';
            await verifyScopedWithdrawal(reader(), c);
            stage = 'proxies';
            if (!probes) throw Error('Missing withdrawal probes');
            const signal = AbortSignal.timeout(10000);
            await Promise.race([
              verifyProxies(probes, c, signal),
              new Promise<never>((_, reject) =>
                signal.addEventListener('abort', () => reject(Error('Observation expired')), { once: true }),
              ),
            ]);
            signal.throwIfAborted();
            const now = Date.now();
            report({
              id,
              stage: 'denied',
              newRequestsDeniedAt: new Date(now).toISOString(),
              priorAssertionsMayRemainUntil: new Date(now + 60000).toISOString(),
            });
            const request = c.role === 'provider' && !c.removedAt;
            stage = request ? 'requestRemoval' : 'confirm';
            const name = request ? 'app_api_request_scoped_removal' : 'app_api_confirm_scoped_withdrawal';
            if ((await rpc(name, { proof: c, observed_at })) !== true) throw Error('Stale withdrawal');
            if (!request) count++;
          } catch (error) {
            report({ id, stage });
            if (conflict(error)) {
              retry = true;
              continue;
            }
          }
          processed.add(c.requestId);
        }
        if (!retry) break;
      } catch (error) {
        report({ stage, attempt: attempt + 1 });
        if (!conflict(error)) break;
      }
    }
    return count;
  }
  async function runOnce() {
    const metrics = (await rpc('app_api_withdrawal_metrics', { gateway })) as {
      pendingCount: number;
      oldestPendingAt: string | null;
    };
    if (!Number.isSafeInteger(metrics.pendingCount) || metrics.pendingCount < 0)
      throw Error('Invalid withdrawal count');
    if (!metrics.pendingCount) return;
    if (!timestamp(metrics.oldestPendingAt)) throw Error('Missing pending time');
    report({
      pendingCount: metrics.pendingCount,
      oldestPendingAt: new Date(metrics.oldestPendingAt!).toISOString(),
    });
    if (!probes) {
      report({ stage: 'missingProbes' });
      return;
    }
    const ops = await rpc('app_api_pending_withdrawals', { gateway, max_rows: 10 });
    if (!Array.isArray(ops) || ops.length > 10) throw Error('Invalid pending withdrawals');
    for (const op of new Set(ops)) {
      if (!b1Configured) {
        await reconcileWithdrawal(op, gateway);
        continue;
      }
      // Each gateway owns its own queue and Admin transport. Never redirect
      // an observation to another gateway or finalize from a partial ACK.
      const scope = await withdrawalScope(op, rpc);
      if (!scope) continue; // Another worker may already have finished it.
      if (!scope.gateways.includes(gateway)) throw Error('Unexpected withdrawal gateway');
      await settleB1Withdrawal(scope, gateway, { runOnce, reconcileWithdrawal }, createB1AckReader(rpc));
    }
  }
  return { runOnce, reconcileWithdrawal };
}
function conflict(error: unknown) {
  return (
    error instanceof Object && 'code' in error && ['40001', '55P03', '40P01'].includes(String(error.code))
  );
}
