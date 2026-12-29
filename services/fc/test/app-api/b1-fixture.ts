import type { ServingFacts } from '../../src/lib/app-api/b1-serving.js';

const environments = { 'A.Test': 1, 'A.Prod': 2, 'B.Test': 3, 'B.Prod': 4 } as const;

export function servingFixture(name: keyof typeof environments = 'A.Test'): ServingFacts {
  const index = environments[name];
  const app = name.startsWith('A.') ? 1 : 2;
  const appId = `10000000-0000-4000-8000-00000000000${app}`;
  const appEnvironmentId = `20000000-0000-4000-8000-00000000000${index}`;
  const id = `30000000-0000-4000-8000-00000000000${index}`;
  const releaseId = `40000000-0000-4000-8000-00000000000${index}`;
  const gitSha = 'a'.repeat(40);
  return {
    teamId: '50000000-0000-4000-8000-000000000001',
    scope: { appId, appEnvironmentId, gatewayEnvironmentId: '60000000-0000-4000-8000-000000000001' },
    source: {
      appId, appEnvironmentId, repositoryId: `github:${app}`, branch: name.endsWith('.Test') ? 'test' : 'main',
      bindingRevision: '9007199254740993', commitSha: gitSha, treeSha: 'b'.repeat(40),
    },
    currentDeploymentId: id,
    latestAttemptId: `70000000-0000-4000-8000-00000000000${index}`,
    deployment: {
      id, environmentId: appEnvironmentId, verifiedId: id, generation: '9007199254740993',
      gitSha, artifactDigest: 'sha256:' + 'c'.repeat(64), configRef: 'd'.repeat(64), releaseId,
    },
    release: { id: releaseId, appId, manifestDigest: 'sha256:' + String(index).repeat(64) },
  };
}
