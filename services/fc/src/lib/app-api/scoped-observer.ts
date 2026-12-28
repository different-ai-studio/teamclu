import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { buildScopedDeployment, type ScopedDeployment } from './deploy-receipt.js';
import { scopedProviderReady } from './provider-readiness.js';
import { scopedProviderJwks } from './scoped-key-jobs.js';
import { assertUuid } from './runtime-types.js';
import type { ScopedAttempt } from './scoped-projection.js';

export type Scope = { appId: string; appEnvironmentId: string; gatewayEnvironmentId: string };
export type DeploymentReadback = {
  teamId: string; appId: string; appEnvironmentId: string; deploymentId: string;
  snapshotRevision: string; artifact: readonly (string | null)[]; upstreamOrigin?: string;
  variables: Record<string, string>;
};
type ProxyRequest = {
  gatewayEnvironmentId: string; gatewayHost: string;
  method: 'GET'; path: '/internal/api/v1/teamclu-readiness'; redirect: 'error';
  headers: { 'x-teamclu-readiness-nonce': string; 'x-teamclu-gateway-environment-id': string };
};

/** Trusted adapters only. Read the serving deployment and its actual variables,
 * never desired configuration. The proxy must be a dedicated isolated transport
 * with a fixed destination. gatewayHost selects a virtual host only. */
export type ScopedObserverDependencies = {
  readDeployment(scope: Scope): Promise<DeploymentReadback>;
  observeProvider(request: Scope & {nonce: string; keyId: string; upstreamOrigin: string}):
    Promise<Parameters<typeof scopedProviderReady>[3]>;
  isolatedProxy(request: ProxyRequest): Promise<{status: number; redirected: boolean; body: unknown}>;
};

export type ScopedObserver = {
  observe(attempt: ScopedAttempt): Promise<boolean>;
  probe(attempt: ScopedAttempt): Promise<boolean>;
};

function deployment(a: ScopedAttempt, side: 'caller' | 'target'): ScopedDeployment {
  const b = a[side];
  const artifact = a[`${side}Artifact`];
  // B1 uses a source digest for archives and the git SHA for git deployments.
  // The snapshot revision changes independently of the deployed artifact.
  const revision = artifact[1] ?? artifact[3];
  const attemptId = a[`${side}DeploymentId`];
  if (!revision || !/^(?:sha256:[a-f0-9]{64}|[a-f0-9]{40})$/.test(revision) ||
      b.teamId !== a.teamId || b.gatewayEnvironmentId !== a.gatewayEnvironmentId ||
      b.appId !== a[`${side}AppId`] || b.appEnvironmentId !== a[`${side}AppEnvironmentId`] ||
      a.attemptId !== a.targetDeploymentId || !a.upstreamOrigin ||
      privateFcTriggerUrl(a.upstreamOrigin, a.upstreamOrigin.split('.')[1]?.replace(/-vpc$/, '')) !== a.upstreamOrigin ||
      a.gatewayHost.length > 253 ||
      !/^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/.test(a.gatewayHost)) {
    throw Error('Invalid scoped deployment');
  }
  return { teamId: b.teamId, appId: b.appId, appEnvironmentId: b.appEnvironmentId, attemptId, revision };
}

function matchesDeployment(a: ScopedAttempt, side: 'caller' | 'target', live: DeploymentReadback,
  expected: Record<string, string>): boolean {
  const { teamId, appId, appEnvironmentId, attemptId } = deployment(a, side);
  if (live.teamId !== teamId || live.appId !== appId || live.appEnvironmentId !== appEnvironmentId ||
      live.deploymentId !== attemptId || live.snapshotRevision !== a[`${side}Revision`] ||
      !isDeepStrictEqual(live.artifact, a[`${side}Artifact`]) ||
      (side === 'target' && live.upstreamOrigin !== a.upstreamOrigin)) return false;
  const { TEAMCLU_INTERNAL_API_GATEWAYS: gateways, ...common } = expected;
  if (!Object.entries(common).every(([key, value]) => live.variables[key] === value)) return false;
  const role = a[side].role;
  const groups = JSON.parse(live.variables.TEAMCLU_INTERNAL_API_GATEWAYS);
  const actual = groups[a.gatewayEnvironmentId][role];
  const wanted = JSON.parse(gateways)[a.gatewayEnvironmentId][role];
  // A caller can have other target hosts and credentials on other gateways.
  if (role === 'caller') {
    const hosts = new Set<string>(), usernames = new Set<string>();
    for (const id of Object.keys(groups)) {
      assertUuid(id);
      const {caller, provider} = groups[id];
      if (caller === undefined && provider) continue;
      assertUuid(caller.username);
      if (usernames.has(caller.username) || !Array.isArray(caller.targets) ||
          typeof caller.password !== 'string' || !caller.password.trim()) return false;
      usernames.add(caller.username);
      for (const host of caller.targets) {
        if (typeof host !== 'string' || host.length > 253 || hosts.has(host) ||
            !/^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return false;
        hosts.add(host);
      }
    }
    if (!actual.targets.includes(a.gatewayHost)) return false;
    return isDeepStrictEqual({...actual, targets: [a.gatewayHost]}, wanted);
  }
  return isDeepStrictEqual(actual, wanted);
}

export function createScopedObserver(deps: ScopedObserverDependencies, env = process.env): ScopedObserver {
  return {
    async observe(a) {
      try {
        const caller = deployment(a, 'caller'), target = deployment(a, 'target');
        const provider = { binding: a.target, key: a.targetPublicKey };
        // Reuse the deployment serializer's scopedCallerCredentials and public
        // key validation. Never pass expected credentials to a readback adapter.
        const callerEnv = buildScopedDeployment(caller, [{
          binding: a.caller, secret: a.callerSecret, targets: [a.gatewayHost],
        }], [], env);
        const targetEnv = buildScopedDeployment(target, [], [provider], env);
        const scope = ({appId, appEnvironmentId}: ScopedDeployment) =>
          ({appId, appEnvironmentId, gatewayEnvironmentId: a.gatewayEnvironmentId});
        const [c, t] = await Promise.all([deps.readDeployment(scope(caller)), deps.readDeployment(scope(target))]);
        if (!matchesDeployment(a, 'caller', c, callerEnv) || !matchesDeployment(a, 'target', t, targetEnv)) return false;
        const nonce = randomUUID();
        const evidence = await deps.observeProvider({...scope(target), nonce, keyId: provider.key.keyId,
          upstreamOrigin: a.upstreamOrigin});
        return scopedProviderReady(target, provider, nonce, evidence);
      } catch { return false; }
    },
    async probe(a) {
      try {
        const target = deployment(a, 'target');
        scopedProviderJwks({binding: a.target, key: a.targetPublicKey});
        const {gatewayEnvironmentId, gatewayHost} = a;
        const nonce = randomUUID();
        const response = await deps.isolatedProxy({
          gatewayEnvironmentId, gatewayHost, method: 'GET', path: '/internal/api/v1/teamclu-readiness',
          redirect: 'error', headers: {'x-teamclu-readiness-nonce':nonce,
            'x-teamclu-gateway-environment-id':gatewayEnvironmentId},
        });
        const {appId, appEnvironmentId, attemptId, revision} = target;
        return response.status === 401 && response.redirected === false && isDeepStrictEqual(response.body,
          {appId, appEnvironmentId, gatewayEnvironmentId, attemptId, revision, nonce, thumbprint:a.targetPublicKey.thumbprint});
      } catch { return false; }
    },
  };
}
