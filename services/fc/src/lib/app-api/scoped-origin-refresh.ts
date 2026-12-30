import { isDeepStrictEqual } from 'node:util';
import { resolveAppFunctionName, type FunctionNamingMode } from '../apps-function-identity.js';
import { privateFcTriggerUrl, signOriginToken, type OriginAuthConfig, type OriginTarget } from '../apps-origin-auth.js';
import { DEV_KONG_ADMIN_ORIGIN } from './direct-kong-admin.js';
import { refreshTargets } from './kong-registry.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';
import type { ScopedAttempt } from './scoped-projection.js';

type Expected = Pick<
  ScopedAttempt,
  | 'requestId'
  | 'targetAppId'
  | 'targetAppEnvironmentId'
  | 'attemptId'
  | 'gatewayEnvironmentId'
  | 'gatewayGeneration'
  | 'gatewayHost'
  | 'upstreamOrigin'
>;
type Row = Expected & {
  snapshotHash: string;
  initial: boolean;
  environmentCode: string;
  appCode: string | null;
  slug: string;
  functionNamingMode: FunctionNamingMode;
  fcFunctionName: string;
  profile: string | null;
};
type Target = OriginTarget & { fcFunctionName: string };
type Preparation = { generation: string; hash: string; lease: string; current(): Promise<void> };
interface Dependencies {
  rpc: ServiceRpc;
  originConfig(binding: { target: Target; profile: string | null }): OriginAuthConfig;
  verifyOrigin(
    endpoint: string,
    target: Target,
    config: OriginAuthConfig,
    profile: string | null,
    signal: AbortSignal,
  ): Promise<void>;
  send: typeof fetch;
  now?(): number;
}

function unavailable(): never {
  throw Error('Scoped origin unavailable');
}

export function originTarget(row: Pick<Row, 'initial' | 'environmentCode' | 'appCode' | 'slug' |
  'functionNamingMode' | 'fcFunctionName' | 'profile' | 'targetAppId' | 'targetAppEnvironmentId'>): Target {
  const { initial, environmentCode, appCode, slug, functionNamingMode, fcFunctionName } = row;
  if (
    typeof initial !== 'boolean' ||
    typeof slug !== 'string' ||
    typeof fcFunctionName !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(fcFunctionName) ||
    !['legacy', 'app_code', 'environment_code'].includes(functionNamingMode) ||
    (!initial && functionNamingMode !== 'environment_code') ||
    (row.profile !== null && (typeof row.profile !== 'string' || !row.profile.trim()))
  )
    unavailable();
  // Same immutable initial-environment rule as app-deploy. Never consult a default pointer.
  const target = {
    appId: row.targetAppId,
    environmentCode,
    appCode,
    slug,
    functionNamingMode,
    fcFunctionName,
    ...(!initial && { originEnvironmentId: row.targetAppEnvironmentId }),
  };
  if (resolveAppFunctionName(target) !== fcFunctionName) unavailable();
  return target;
}

export function createScopedOriginRefresh(gateway: string, deps: Dependencies) {
  const now = deps.now ?? (() => performance.now());
  let due = 0;

  async function discover(scope?: Preparation, expected?: Expected[]) {
    const rows = await deps.rpc('app_api_scoped_origin_targets', {
      p_gateway: gateway,
      p_generation: scope?.generation ?? null,
      p_hash: scope?.hash ?? null,
      p_lease: scope?.lease ?? null,
    });
    if (!Array.isArray(rows) || (expected && expected.length !== rows.length)) unavailable();
    const seen = new Set<string>(),
      targets = new Map<string, Row>();
    const owners = new Map<string, string>(),
      requests = new Map<string, Set<string>>();
    for (const row of rows as Row[]) {
      for (const id of [row.requestId, row.targetAppId, row.targetAppEnvironmentId, row.attemptId]) assertUuid(id);
      if (
        seen.has(row.requestId) ||
        row.gatewayEnvironmentId !== gateway ||
        typeof row.snapshotHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(row.snapshotHash) ||
        typeof row.gatewayGeneration !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(row.gatewayGeneration) ||
        typeof row.upstreamOrigin !== 'string' ||
        privateFcTriggerUrl(row.upstreamOrigin, 'cn-hangzhou') !== row.upstreamOrigin
      )
        unavailable();
      if (row.snapshotHash !== rows[0].snapshotHash || row.gatewayGeneration !== rows[0].gatewayGeneration)
        unavailable();
      for (const key of [row.targetAppEnvironmentId, row.upstreamOrigin, row.gatewayHost]) {
        if (owners.has(key) && owners.get(key) !== row.attemptId) unavailable();
        owners.set(key, row.attemptId);
      }
      seen.add(row.requestId);
      const ids = requests.get(row.attemptId) ?? new Set<string>();
      ids.add(row.requestId);
      requests.set(row.attemptId, ids);
      if (scope) {
        const edge = expected.find((a) => a.requestId === row.requestId);
        if (
          !edge ||
          row.snapshotHash !== scope.hash ||
          row.gatewayGeneration !== scope.generation ||
          edge.gatewayEnvironmentId !== gateway ||
          edge.gatewayGeneration !== scope.generation ||
          edge.targetAppId !== row.targetAppId ||
          edge.targetAppEnvironmentId !== row.targetAppEnvironmentId ||
          edge.attemptId !== row.attemptId ||
          edge.upstreamOrigin !== row.upstreamOrigin ||
          edge.gatewayHost !== row.gatewayHost
        )
          unavailable();
      }
      const prior = targets.get(row.attemptId);
      if (prior && !isDeepStrictEqual({ ...prior, requestId: row.requestId }, row)) unavailable();
      targets.set(row.attemptId, row);
    }
    return { rows, targets, requests };
  }

  async function refresh(scope?: Preparation, expected?: Expected[]) {
    try {
      const signal = AbortSignal.timeout(25000);
      const first = await discover(scope, expected);
      if (!first.targets.size) return;
      const verified = new Map<Row, { target: Target; config: OriginAuthConfig }>();
      // Do not let one unavailable provider starve independent acknowledged targets.
      await refreshTargets([...first.targets.values()], async (row) => {
        signal.throwIfAborted();
        const target = originTarget(row);
        const config = deps.originConfig({ target, profile: row.profile });
        await deps.verifyOrigin(row.upstreamOrigin, target, config, row.profile, signal);
        verified.set(row, { target, config });
      }).catch(() => {
        if (scope) unavailable();
      });
      // Never queue a signer behind an upload using the previous wave's authority.
      const pending = [...verified.keys()];
      const waveSize = 4;
      const issued = now();
      let failed = verified.size !== first.targets.size;
      for (let start = 0; start < pending.length; start += waveSize) {
        signal.throwIfAborted();
        if (scope) await scope.current();
        const current = await discover(scope, expected);
        if (scope && !isDeepStrictEqual(first.rows, current.rows)) unavailable();
        const wave = pending.slice(start, start + waveSize);
        const results = await Promise.allSettled(
          wave.map(async (row) => {
            signal.throwIfAborted();
            if (
              !isDeepStrictEqual(row, current.targets.get(row.attemptId)) ||
              !isDeepStrictEqual(first.requests.get(row.attemptId), current.requests.get(row.attemptId))
            )
              unavailable();
            const { target, config } = verified.get(row)!;
            const originHost = new URL(row.upstreamOrigin).hostname;
            const token = await signOriginToken(config, target, originHost);
            signal.throwIfAborted();
            const response = await deps.send(DEV_KONG_ADMIN_ORIGIN + '/teamclu/origin-token', {
              method: 'POST',
              redirect: 'error',
              signal,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                environmentId: gateway,
                targetAppId: row.targetAppId,
                attemptId: row.attemptId,
                originHost,
                token,
              }),
            });
            if (
              response.status !== 200 ||
              response.redirected ||
              !isDeepStrictEqual(await response.json(), { ok: true })
            )
              unavailable();
          }),
        );
        if (results.some((result) => result.status === 'rejected')) {
          if (scope) unavailable();
          failed = true;
        }
      }
      if (failed) unavailable();
      if (!scope) due = issued + 20000;
    } catch {
      unavailable();
    }
  }

  return {
    prepare: (attempts: Expected[], scope: Preparation) => refresh(scope, attempts),
    async renew() {
      if (now() >= due) await refresh();
    },
  };
}
