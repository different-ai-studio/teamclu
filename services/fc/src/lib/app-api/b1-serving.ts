import { isDeepStrictEqual } from 'node:util';
import { isBindingRevision } from '../app-environments/access.js';
import { validEnvironmentBranch } from '../app-environments/create.js';
import { isEnvironmentRepositoryId } from '../app-platform/deps.js';
import type { SourcePin } from '../repository-contract.js';
import { assertUuid } from './runtime-types.js';
import type { ServingBinding } from './scoped-fc-readback.js';
import type { Scope } from './scoped-observer.js';

export type ServingFacts = {
  scope: Scope;
  teamId: ServingBinding['teamId'];
  source: SourcePin;
  currentDeploymentId: ServingBinding['deploymentId'] | null;
  latestAttemptId: string | null;
  deployment: {
    id: string; environmentId: string; verifiedId: string | null; generation: string;
    gitSha: string; artifactDigest: string; configRef: string | null; releaseId: string | null;
  };
  release: { id: string; appId: string; manifestDigest: string } | null;
};

const git = /^[0-9a-f]{40}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const matches = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value);

// Validation and comparison must see the same fields, without running getters.
function record<T>(value: T, keys: (keyof T)[]): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });
}

export function validSourcePin(source: SourcePin, appId: string, appEnvironmentId: string) {
  return record(source, ['appId', 'appEnvironmentId', 'repositoryId', 'branch', 'bindingRevision', 'commitSha', 'treeSha']) &&
    source.appId === appId && source.appEnvironmentId === appEnvironmentId &&
    isEnvironmentRepositoryId(source.repositoryId) && typeof source.branch === 'string' && validEnvironmentBranch(source.branch) &&
    isBindingRevision(source.bindingRevision) && matches(source.treeSha, git) &&
    matches(source.commitSha, git);
}

function valid(facts: ServingFacts) {
  if (!record(facts, ['scope', 'teamId', 'source', 'currentDeploymentId', 'latestAttemptId', 'deployment', 'release'])) return false;
  const { scope, teamId, source, currentDeploymentId, latestAttemptId, deployment, release } = facts;
  if (!release || !record(release, ['id', 'appId', 'manifestDigest']) ||
    !record(scope, ['appId', 'appEnvironmentId', 'gatewayEnvironmentId']) ||
    !record(deployment, ['id', 'environmentId', 'verifiedId', 'generation', 'gitSha', 'artifactDigest', 'configRef', 'releaseId'])) return false;
  const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
  for (const id of [teamId, appId, appEnvironmentId, gatewayEnvironmentId, deployment.id, release.id]) assertUuid(id);
  if (latestAttemptId !== null) assertUuid(latestAttemptId);

  return currentDeploymentId === deployment.id && deployment.verifiedId === deployment.id &&
    deployment.environmentId === appEnvironmentId && isBindingRevision(deployment.generation) &&
    deployment.releaseId === release.id && release.appId === appId &&
    matches(release.manifestDigest, digest) && matches(deployment.artifactDigest, digest) &&
    (deployment.configRef === null || matches(deployment.configRef, /\S/)) &&
    validSourcePin(source, appId, appEnvironmentId) && source.commitSha === deployment.gitSha;
}

/** Both inputs come from independent trusted reads. A later failed attempt
 * can advance latestAttemptId without changing the serving deployment. */
export function matchServing(facts: ServingFacts, expected: ServingFacts): boolean {
  try {
    if (!valid(facts) || !valid(expected)) return false;
    return isDeepStrictEqual({ ...facts, latestAttemptId: null }, { ...expected, latestAttemptId: null });
  } catch {
    return false;
  }
}
