import assert from 'node:assert/strict';
import test from 'node:test';
import { matchServing, type ServingFacts } from '../../src/lib/app-api/b1-serving.js';
import { servingFixture } from './b1-fixture.js';

test('a failed latest attempt does not replace verified d1 on any of the four environments', () => {
  for (const name of ['A.Test', 'A.Prod', 'B.Test', 'B.Prod'] as const) {
    const expected = servingFixture(name);
    expected.latestAttemptId = expected.currentDeploymentId;
    const facts = servingFixture(name);
    assert.equal(matchServing(facts, expected), true);
    assert.equal(matchServing({ ...facts, latestAttemptId: null }, expected), true);
    assert.equal(matchServing({ ...facts, currentDeploymentId: facts.latestAttemptId }, expected), false);
  }
});

test('same artifact and release on a different deployment require fresh evidence', () => {
  const facts = servingFixture();
  facts.currentDeploymentId = facts.deployment.verifiedId = facts.deployment.id = facts.latestAttemptId!;
  assert.equal(matchServing(facts, servingFixture()), false);
});

test('null config only matches null', () => {
  const facts = servingFixture();
  facts.deployment.configRef = null;
  assert.equal(matchServing(facts, servingFixture()), false);
  assert.equal(matchServing(servingFixture(), facts), false);
  const expected = servingFixture();
  expected.deployment.configRef = null;
  assert.equal(matchServing(facts, expected), true);
});

const otherId = '90000000-0000-4000-8000-000000000001';
const changes: Record<string, (row: ServingFacts) => void> = {
  team: f => f.teamId = otherId,
  gateway: f => f.scope.gatewayEnvironmentId = otherId,
  app: f => f.scope.appId = f.source.appId = f.release!.appId = otherId,
  environment: f => f.scope.appEnvironmentId = f.source.appEnvironmentId = f.deployment.environmentId = otherId,
  repository: f => f.source.repositoryId = 'github:42',
  branch: f => f.source.branch = 'main',
  revision: f => f.source.bindingRevision = '9007199254740992',
  tree: f => f.source.treeSha = 'e'.repeat(40),
  commit: f => f.deployment.gitSha = f.source.commitSha = 'f'.repeat(40),
  generation: f => f.deployment.generation = '9007199254740992',
  artifact: f => f.deployment.artifactDigest = 'sha256:' + 'e'.repeat(64),
  config: f => f.deployment.configRef = 'e'.repeat(64),
  release: f => f.deployment.releaseId = f.release!.id = otherId,
  manifest: f => f.release!.manifestDigest = 'sha256:' + 'e'.repeat(64),
};
for (const [field, change] of Object.entries(changes)) {
  test(`independent expected evidence pins ${field}`, () => {
    const facts = servingFixture();
    change(facts);
    assert.equal(matchServing(facts, servingFixture()), false);
  });
}

test('historical deployments without releases stay unchanged and ineligible', () => {
  const history = servingFixture();
  history.deployment.releaseId = null;
  history.release = null;
  const before = structuredClone(history);
  assert.equal(matchServing(history, before), false);
  assert.deepEqual(history, before);
});

const invalid: Record<string, (row: ServingFacts) => void> = {
  extraSourceField: f => Object.assign(f.source, { branchOverride: 'other' }),
  sourceApp: f => f.source.appId = otherId,
  sourceEnvironment: f => f.source.appEnvironmentId = otherId,
  sourceCommit: f => f.source.commitSha = 'f'.repeat(40),
  deploymentEnvironment: f => f.deployment.environmentId = otherId,
  current: f => f.currentDeploymentId = null,
  candidate: f => f.deployment.verifiedId = null,
  verification: f => f.deployment.verifiedId = otherId,
  releaseId: f => f.deployment.releaseId = null,
  releaseReference: f => f.release!.id = otherId,
  releaseApp: f => f.release!.appId = otherId,
  missingRelease: f => f.release = null,
  team: f => f.teamId = '',
  repository: f => f.source.repositoryId = 'github:0',
  branch: f => f.source.branch = '../main',
  revision: f => Object.assign(f.source, { bindingRevision: 42 }),
  generation: f => f.deployment.generation = '9223372036854775808',
  tree: f => f.source.treeSha = '',
  sha: f => f.deployment.gitSha = f.source.commitSha = 'short',
  artifact: f => f.deployment.artifactDigest = 'short',
  manifest: f => f.release!.manifestDigest = '',
  config: f => Reflect.deleteProperty(f.deployment, 'configRef'),
  attempt: f => f.latestAttemptId = 'bad',
};
for (const [field, change] of Object.entries(invalid)) {
  test(`matching but invalid evidence cannot certify ${field}`, () => {
    const facts = servingFixture();
    const expected = servingFixture();
    change(facts);
    change(expected);
    assert.equal(matchServing(facts, expected), false);
  });
}

test('malformed runtime records fail closed on either side', () => {
  for (const row of [null, undefined, {}, [], Object.assign([], servingFixture()), Object.create(servingFixture()), { ...servingFixture(), source: null },
    { ...servingFixture(), scope: [] }, { ...servingFixture(), deployment: false }]) {
    const malformed = row as ServingFacts;
    assert.equal(matchServing(malformed, servingFixture()), false);
    assert.equal(matchServing(servingFixture(), malformed), false);
    assert.equal(matchServing(malformed, malformed), false);
  }
});

test('hidden team and nested evidence cannot disappear from the comparison', () => {
  for (const select of [
    (f: ServingFacts) => [f, 'teamId'] as const,
    (f: ServingFacts) => [f.scope, 'gatewayEnvironmentId'] as const,
    (f: ServingFacts) => [f.source, 'repositoryId'] as const,
    (f: ServingFacts) => [f.deployment, 'configRef'] as const,
    (f: ServingFacts) => [f.release!, 'manifestDigest'] as const,
  ]) {
    const facts = servingFixture();
    const expected = servingFixture();
    facts.teamId = otherId;
    for (const row of [facts, expected]) {
      const [record, key] = select(row);
      Object.defineProperty(record, key, { enumerable: false });
    }
    assert.equal(matchServing(facts, expected), false);
    assert.equal(matchServing(expected, expected), false);
  }
});

test('accessor evidence is rejected without reading it', () => {
  const facts = servingFixture();
  let reads = 0;
  Object.defineProperty(facts.deployment, 'configRef', {
    enumerable: true,
    get() { reads++; return 'd'.repeat(64); },
  });
  assert.equal(matchServing(facts, servingFixture()), false);
  assert.equal(reads, 0);
});

for (const [repositoryId, accepted] of [
  ['bogus:1', false],
  ['gitea:1', false],
  ['github:1', true],
  ['gitea:forge.test:3000:1', true],
] as const) {
  test(`repository identity ${repositoryId} follows the B2 provider contract`, () => {
    const facts = servingFixture();
    const expected = servingFixture();
    facts.source.repositoryId = repositoryId;
    expected.source.repositoryId = repositoryId;
    assert.equal(matchServing(facts, expected), accepted);
  });
}
