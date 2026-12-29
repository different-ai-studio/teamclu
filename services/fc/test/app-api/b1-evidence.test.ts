import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { deploymentSource, servingReader, type OperationMaterial } from '../../src/lib/app-api/b1-evidence.js';
import type { ZipArtifact } from '../../src/lib/app-environments/archive-evidence.js';
import { readScopedBinding, type ScopedBinding } from '../../src/lib/app-api/scoped-bindings.js';
import type { ServingFacts } from '../../src/lib/app-api/b1-serving.js';
import { createScopedFcReadback } from '../../src/lib/app-api/scoped-fc-readback.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { servingFixture, setup } from './scoped-fc-fixture.js';

const pin = (appId: string, appEnvironmentId: string, bindingRevision: string) => ({
  appId, appEnvironmentId, bindingRevision, repositoryId: 'github:43', branch: 'main',
  commitSha: 'a'.repeat(40), treeSha: 'b'.repeat(40),
});

function sealedRelease(source: ServingFacts['source'], attemptId: string, digest: string, checksum: string,
  container: boolean, versionId = 'v1', size = 1024) {
  const { appId, appEnvironmentId } = source;
  const stageKey = 'env-deployments/' + appEnvironmentId + '/' + attemptId + '/code.zip';
  const id = createHash('sha256').update(JSON.stringify(['archive', stageKey, 'version-1'])).digest('hex');
  const locator = container ? 'registry.test/image@' + digest :
    'oss://archive/app-releases/' + appId + '/' + attemptId + '/' + id + '/code.zip';
  const sealed: OperationMaterial['sealed'] = {
    id: randomUUID(), appId, manifestDigest: 'sha256:' + '2'.repeat(64), configRef: null,
    manifest: { source: { ...source }, artifact: container
      ? { kind: 'container', locator, digest }
      : { kind: 'zip', locator, digest, versionId, size, crc64: checksum } },
    archive: container ? null : { stageBucket: 'archive', stageKey, versionId: 'version-1',
      releaseBucket: 'archive', archiveChecksum: checksum, digest, sealedVersionId: versionId, size, recovery: null },
  };
  return sealed;
}

function candidate(update = false, change?: (m: OperationMaterial) => void, container = false) {
  const f = setup(false, update, false, () => change?.(material));
  const { teamId, appId, appEnvironmentId, attemptId, generation, revision } = f.target;
  const operation = { teamId, appId, appEnvironmentId, attemptId, generation,
    operationId: f.operationId, bindingRevision: '9007199254740993' };
  const source = pin(appId, appEnvironmentId, operation.bindingRevision);
  f.input.gitCommitSha = source.commitSha;
  const sealed = sealedRelease(source, attemptId, revision, '1234567890', container,
    f.input.archiveEvidence?.versionId, f.input.archiveEvidence?.size);
  const material: OperationMaterial = {
    sealed,
    ...f.material, operation, source, target: { ...f.target, gitCommitSha: source.commitSha },
    receipt: { appEnvironmentId, attemptId, status: 'running', artifactDigest: revision, releaseId: sealed.id,
      configRef: null, manifestDigest: sealed.manifestDigest, artifactLocator: sealed.manifest.artifact.locator },
  };
  if (container) {
    f.input.declaration = { build: { kind: 'container', output: '.', context: '.', dockerfile: 'Dockerfile' }, start: { port: 9000 } };
    f.input.image = material.target.image = 'registry.test/image@' + revision;
    delete material.target.sealedArchive;
    delete f.input.ossBucketName;
    delete f.input.archiveEvidence;
    f.input.ossObjectName = '';
    f.input.resources!.artifactKey = material.target.artifactKey = null;
    f.deps.ownsImage = () => true;
    f.deps.verifyImagePush = async () => true;
  }
  return { ...f, material, operation, async deploy() {
    const scoped = await deploymentSource(operation, async () => material);
    f.deps.scopedDeployment = scoped;
    f.archive.check = scoped.checkedArchiveChecksum;
    return f.release();
  } };
}

test('fresh ZIP and immutable container writes require matching operation and sealed artifact', async t => {
  t.after(installOriginEnv());
  for (const [update, container] of [[false, false], [true, false], [false, true]]) {
    const f = candidate(update, undefined, container);
    assert.equal((await f.deploy()).providerOutcome, 'confirmed');
    assert.equal(f.writes.length, 1);
  }
  const f = candidate(false, undefined, true);
  f.material.target.image = f.input.image = 'registry.test/image@sha256:' + 'd'.repeat(64);
  await assert.rejects(f.deploy());
  assert.equal(f.writes.length, 0);
});

for (const update of [false, true]) {
  test('OSS-time drift blocks FC ' + (update ? 'update' : 'create'), async t => {
    t.after(installOriginEnv());
    for (const change of [
      m => { m.callers[0].secret.revoked_at = 'now'; },
      m => { m.operation.operationId = randomUUID(); },
      m => { m.operation.bindingRevision = m.source.bindingRevision = '9007199254740992'; },
      m => { m.operation.attemptId = m.target.attemptId = m.receipt.attemptId = randomUUID(); },
      m => { m.source.branch = 'other'; },
      m => { m.receipt.releaseId = randomUUID(); },
      m => { m.receipt.status = 'failed'; },
      m => { m.target.artifactKey = null; },
    ] satisfies ((m: OperationMaterial) => void)[]) {
      const f = candidate(update, change);
      await assert.rejects(f.deploy(), { providerOutcome: 'not_written' });
      assert.equal(f.writes.length, 0);
    }
  });
}

test('missing or inconsistent operation, source and B2 receipt fail closed', async () => {
  for (const change of [
    m => { m.operation.operationId = m.operation.attemptId; },
    m => { m.target.teamId = randomUUID(); },
    m => { m.target.generation = '7'; },
    m => { m.target.gitCommitSha = 'f'.repeat(40); },
    m => { m.source.repositoryId = ''; },
    m => { m.receipt.attemptId = m.operation.operationId; },
    m => { m.receipt.appEnvironmentId = randomUUID(); },
    m => { m.receipt.status = 'pending'; },
    m => { m.receipt.artifactDigest = 'sha256:' + 'f'.repeat(64); },
    m => { Reflect.deleteProperty(m.receipt, 'releaseId'); },
  ] satisfies ((m: OperationMaterial) => void)[]) {
    const { material, operation } = candidate();
    change(material);
    await assert.rejects(deploymentSource(operation, async () => material));
  }
  const { operation } = candidate();
  await assert.rejects(deploymentSource(operation, async () => null));
  await assert.rejects(deploymentSource(operation, async () => { throw Error('private'); }), e => !String(e).includes('private'));
});

function serving(t: TestContext, container = false, provider = false) {
  const { scope: callerScope, caller, target, callerLive, env, fc } = servingFixture(t);
  const binding = provider ? target : caller;
  const scope = { ...callerScope, appId: binding.appId, appEnvironmentId: binding.appEnvironmentId };
  const { appId, appEnvironmentId } = scope;
  const { deploymentId: attemptId, teamId } = binding;
  const generation = binding.artifact[0]!;
  const source = pin(appId, appEnvironmentId, '1');
  const artifactDigest = binding.artifact[1]!;
  const sealed = sealedRelease(source, attemptId, artifactDigest, '457', container);
  const releaseId = sealed.id;
  if (container) {
    Object.assign(binding.receipt, { artifactKind: 'image-sha256', artifactIdentity: artifactDigest.slice(7) });
    Object.assign(fc, { customContainerConfig: { resolvedImageUri: 'registry.test/image@' + artifactDigest } });
  }
  binding.artifact = [generation, artifactDigest, null, source.commitSha];
  const facts: ServingFacts = {
    scope: { ...scope }, teamId, source, currentDeploymentId: attemptId, latestAttemptId: randomUUID(),
    deployment: { id: attemptId, environmentId: appEnvironmentId, verifiedId: attemptId, generation,
      gitSha: source.commitSha, artifactDigest, configRef: null, releaseId },
    release: { id: releaseId, appId, manifestDigest: 'sha256:' + '2'.repeat(64) },
  };
  const expected = structuredClone(facts);
  expected.latestAttemptId = attemptId;
  const receipt = { appEnvironmentId, attemptId, releaseId, artifactDigest, status: 'succeeded', configRef: null,
    manifestDigest: sealed.manifestDigest, artifactLocator: sealed.manifest.artifact.locator };
  const snapshot = {
    teamId, appId, appEnvironmentId, lifecycle: 'active' as const, frozen: false,
    currentDeploymentId: attemptId, gatewayEnvironmentIds: [] as string[],
    generation: '9', bindingRevision: '2',
    revision: JSON.stringify([1, appId, appEnvironmentId, '2', '9', attemptId]),
  };
  binding.snapshotRevision = snapshot.revision;
  // Model app_api_scoped_binding separately from the deployed FC material.
  const deployed = provider ? binding.providers[0] : binding.callers[0];
  const current: { row: ScopedBinding | null } = { row: structuredClone(deployed.binding) };
  const read = servingReader(async s => {
    const identity = await readScopedBinding({
      actorId: randomUUID(), teamId, query: async () => ({ rows: [{ binding: current.row }] }),
    }, s.gatewayEnvironmentId, s.appId, s.appEnvironmentId, provider ? 'provider' : 'caller');
    return { facts, expected, binding, receipt, snapshot, sealed, scopedBindings: [identity] };
  });
  const signal = new AbortController().signal;
  const readFc = createScopedFcReadback(read, env,
    () => ({ routeDomain: 'origin.test', activeKey: { version: 'a', masterKey: randomBytes(32) } }));
  return { scope, signal, read, facts, expected, binding, receipt, snapshot, sealed, current, callerLive, readFc: () => readFc(scope, signal) };
}

test('an unrelated failed attempt preserves live FC evidence, extra internal variables invalidate it', async t => {
  const f = serving(t);
  assert.equal((await f.readFc()).deploymentId, f.binding.deploymentId);
  Object.assign(f.callerLive.variables, { TEAMCLU_INTERNAL_API_EXTRA: 'stale' });
  await assert.rejects(f.readFc(), /unavailable/);
});

test('unknown, aborted, stale and cross-scope serving evidence is never returned', async t => {
  const { scope, signal, read } = serving(t);
  assert.equal(await servingReader(async () => null)(scope, signal), null);
  assert.equal(await servingReader(async () => { throw Error('private'); })(scope, signal), null);
  assert.equal(await read(scope, AbortSignal.abort()), null);
  assert.equal(await read({ ...scope, gatewayEnvironmentId: randomUUID() }, signal), null);
  for (const change of [
    f => { f.facts.deployment.releaseId = null; },
    f => { f.facts.release!.appId = randomUUID(); },
    f => { f.receipt.status = 'pending'; },
    f => { f.receipt.attemptId = randomUUID(); },
    f => { f.receipt.appEnvironmentId = randomUUID(); },
    f => { f.receipt.releaseId = randomUUID(); },
    f => { f.receipt.artifactDigest = 'sha256:' + '3'.repeat(64); },
    f => { f.binding.teamId = randomUUID(); },
    f => { f.binding.appEnvironmentId = randomUUID(); },
    f => { f.binding.deploymentId = randomUUID(); },
    f => { f.binding.snapshotRevision = f.callerLive.snapshotRevision; },
    f => { f.snapshot.teamId = randomUUID(); },
    f => { f.snapshot.appId = randomUUID(); },
    f => { f.snapshot.appEnvironmentId = randomUUID(); },
    f => { f.snapshot.currentDeploymentId = randomUUID(); },
    f => { f.snapshot.frozen = true; },
    f => { Object.assign(f.snapshot, { lifecycle: 'recycled' }); },
    f => { f.snapshot.bindingRevision = '3'; },
    f => { f.snapshot.generation = '10'; },
    f => { f.snapshot.revision = f.callerLive.snapshotRevision; },
    f => { f.binding.artifact = ['9', ...f.binding.artifact.slice(1)]; },
    f => { f.binding.artifact = ['7', ...f.binding.artifact.slice(1)]; },
    f => { f.binding.artifact = ['8', null, null, f.facts.source.commitSha]; },
    f => { f.binding.artifact = ['8', f.receipt.artifactDigest, null, 'f'.repeat(40)]; },
    f => { Object.assign(f.binding.receipt, { artifactKind: 'image-sha256', artifactIdentity: 'a'.repeat(64) }); },
  ] satisfies ((f: ReturnType<typeof serving>) => void)[]) {
    const f = serving(t);
    change(f);
    assert.ok((await f.read(f.scope, f.signal)) === null);
  }
});

test('credentials are pinned before finalize, including the first guard read', async t => {
  t.after(installOriginEnv());
  const f = candidate();
  f.deps.scopedDeployment = await deploymentSource(f.operation, async () => f.material);
  const caller = f.material.callers[0];
  caller.targets = [...caller.targets, 'e-' + 'a'.repeat(32) + '.gateway.test'];
  await assert.rejects(f.release(), { providerOutcome: 'not_written' });
  assert.equal(f.writes.length, 0);
});

test('missing trigger confirmation after dispatch preserves an unknown outcome and write marker', async t => {
  t.after(installOriginEnv());
  const f = candidate();
  f.deps.fcOps.readHttpTriggerId = async () => { throw Error('unavailable'); };
  await assert.rejects(f.deploy(), { providerOutcome: 'unknown', providerOutcomeUnknown: true });
  assert.equal(f.writes.length, 1);
  assert.ok(f.writes[0].TEAMCLU_DEPLOY_MARKER);
  assert.equal(f.material.receipt.status, 'running');
});

test('a malformed source pin cannot become valid by cloning it', async () => {
  const { operation, material } = candidate();
  Object.defineProperty(material.source, 'alias', { value: 'extra', enumerable: false });
  await assert.rejects(deploymentSource(operation, async () => material));
});

test('a current snapshot cannot predate the serving generation or pinned source revision', async t => {
  for (const [generation, bindingRevision] of [['7', '2'], ['9', '0'], ['9', '02'], ['9.0', '2']]) {
    const { snapshot, binding, read, scope, signal } = serving(t);
    const revision = JSON.stringify([1, scope.appId, scope.appEnvironmentId, bindingRevision, generation, binding.deploymentId]);
    Object.assign(snapshot, { generation, bindingRevision, revision });
    binding.snapshotRevision = revision;
    assert.ok((await read(scope, signal)) === null);
  }
});

test('first read rejects cross-app releases, mismatched source, archive version or manifest', async t => {
  t.after(installOriginEnv());
  for (const change of [
    m => { m.receipt.releaseId = randomUUID(); },
    m => { m.sealed.appId = randomUUID(); },
    m => { m.sealed.manifest.source.branch = 'other'; },
    m => { m.sealed.manifest.artifact.digest = 'sha256:' + '7'.repeat(64); },
    m => { Object.assign(m.sealed.manifest.artifact, { kind: 'container' }); },
    m => { m.sealed.manifest.artifact.locator = m.receipt.artifactLocator = m.target.artifactKey!; },
    m => { m.sealed.archive!.stageKey = 'other/code.zip'; },
    m => { m.sealed.archive!.versionId = 'version-2'; },
    m => { m.sealed.archive!.digest = 'sha256:' + '7'.repeat(64); },
    m => { m.sealed.archive!.archiveChecksum = '18446744073709551616'; },
    m => { m.sealed.configRef = 'other'; },
    m => { m.sealed.manifestDigest = 'sha256:' + '7'.repeat(64); },
  ] satisfies ((m: OperationMaterial) => void)[]) {
    const f = candidate();
    change(f.material);
    await assert.rejects(f.deploy());
    assert.equal(f.writes.length, 0);
  }
  const f = candidate(false, undefined, true);
  f.material.target.image = f.input.image = 'registry.test/other@' + f.target.revision;
  await assert.rejects(f.deploy());
  assert.equal(f.writes.length, 0);
});

test('the actual FC archive read must match the pinned SHA-bound CRC64 before create and update', async t => {
  t.after(installOriginEnv());
  for (const update of [false, true]) {
    const f = candidate(update);
    f.archive.checksum = '456';
    await assert.rejects(f.deploy(), { providerOutcome: 'not_written' });
    assert.equal(f.writes.length, 0);
  }
  for (const mismatch of ['unwired', 'bucket', 'key', 'proof']) {
    const f = candidate();
    const scoped = await deploymentSource(f.operation, async () => f.material);
    f.deps.scopedDeployment = scoped;
    if (mismatch !== 'unwired') {
      f.archive.check = (bucket, key, actual) => scoped.checkedArchiveChecksum(
        mismatch === 'bucket' ? 'other' : bucket, mismatch === 'key' ? 'other/code.zip' : key, actual,
        mismatch === 'proof' ? undefined : f.input.archiveEvidence);
    }
    await assert.rejects(f.release(), { providerOutcome: 'not_written' });
    assert.equal(f.writes.length, 0);
  }
});

test('independent sealed release and FC receipt must agree for containers and ZIPs', async t => {
  const image = serving(t, true);
  assert.equal((await image.readFc()).deploymentId, image.binding.deploymentId);
  for (const change of [
    f => { f.sealed.id = randomUUID(); },
    f => { f.sealed.appId = randomUUID(); },
    f => { f.sealed.manifestDigest = 'sha256:' + '4'.repeat(64); },
    f => { f.sealed.manifest.source.treeSha = 'c'.repeat(40); },
    f => { Object.defineProperty(f.sealed.manifest.source, 'alias', { value: 'extra' }); },
    f => { f.sealed.manifest.artifact.digest = 'sha256:' + '4'.repeat(64); },
    f => { f.sealed.manifest.artifact.locator = 'registry.test/other@' + f.receipt.artifactDigest; },
    f => { f.sealed.configRef = f.receipt.configRef = 'other'; },
    f => { f.sealed.archive!.archiveChecksum = '458'; },
    f => { f.sealed.archive!.versionId = 'version-2'; },
  ] satisfies ((f: ReturnType<typeof serving>) => void)[]) {
    const f = serving(t);
    change(f);
    await assert.rejects(f.readFc(), /unavailable/);
  }
  for (const container of [false, true]) {
    const f = serving(t, container);
    const other = sealedRelease(f.facts.source, f.binding.deploymentId, f.receipt.artifactDigest, '457', !container);
    Object.assign(f.sealed, { manifest: other.manifest, archive: other.archive });
    f.receipt.artifactLocator = other.manifest.artifact.locator;
    await assert.rejects(f.readFc(), /unavailable/);
  }
});

test('scoped placement and current identity work without any legacy ready enrollment', async t => {
  const f = serving(t);
  assert.deepEqual(f.snapshot.gatewayEnvironmentIds, []);
  assert.equal((await f.readFc()).deploymentId, f.binding.deploymentId);
  f.current.row = null;
  await assert.rejects(f.readFc(), /unavailable/);
});

test('legacy gateway membership cannot replace withdrawn or superseded scoped identity', async t => {
  for (const change of [null, { gatewayEnvironmentId: randomUUID() }, { reservationId: randomUUID() },
    { secretId: randomUUID() }, { revision: 2 }]) {
    const f = serving(t);
    f.snapshot.gatewayEnvironmentIds.push(f.scope.gatewayEnvironmentId);
    f.current.row = change && { ...f.current.row!, ...change };
    await assert.rejects(f.readFc(), /unavailable/);
  }
});

test('scoped provider on an empty legacy list must still match the active signing key', async t => {
  const f = serving(t, false, true);
  assert.equal((await f.readFc()).deploymentId, f.binding.deploymentId);
  f.current.row = { ...f.current.row!, keyId: 'v2-' + randomUUID() };
  await assert.rejects(f.readFc(), /unavailable/);
});

test('the first pin binds the B2 sealed archive and excludes it from container targets', async () => {
  for (const change of [
    m => { delete m.target.sealedArchive; },
    m => {
      const archive = m.sealed.archive!;
      archive.versionId = 'null';
      const id = createHash('sha256')
        .update(JSON.stringify([archive.stageBucket, archive.stageKey, archive.versionId])).digest('hex');
      m.target.sealedArchive!.locator = m.receipt.artifactLocator = m.sealed.manifest.artifact.locator =
        m.receipt.artifactLocator.replace(/[a-f0-9]{64}/, id);
    },
    m => { m.target.sealedArchive!.locator += '.other'; },
    m => { m.target.sealedArchive!.digest = 'sha256:' + '7'.repeat(64); },
    m => { Object.defineProperty(m.sealed.manifest.source, 'alias', { value: 'extra' }); },
  ] satisfies ((m: OperationMaterial) => void)[]) {
    const { material, operation } = candidate();
    change(material);
    await assert.rejects(deploymentSource(operation, async () => material));
  }
  const { material, operation, target } = candidate(false, undefined, true);
  material.target.sealedArchive = target.sealedArchive;
  await assert.rejects(deploymentSource(operation, async () => material));
});

test('a matching CRC64 on staging cannot authorize a sealed release write', async () => {
  const { operation, material } = candidate();
  const scoped = await deploymentSource(operation, async () => material);
  assert.ok(await scoped.read());
  const { stageBucket, stageKey, archiveChecksum } = material.sealed.archive!;
  const original = material.sealed.manifest.artifact;
  assert.ok(original.kind === 'zip');
  assert.equal(scoped.checkedArchiveChecksum(stageBucket, stageKey, archiveChecksum, original), undefined);
  assert.equal(await scoped.read(), null);
});

function recovered(update = false, change?: (m: OperationMaterial) => void) {
  const f = candidate(update, change);
  const original = f.input.archiveEvidence!;
  const key = f.input.ossObjectName.replace(/[a-f0-9]{64}/, 'd'.repeat(64));
  const recovery: ZipArtifact = { ...original, locator: 'oss://archive/' + key, versionId: 'restored-2' };
  f.input.ossObjectName = key;
  f.material.sealed.archive!.recovery = recovery;
  return { ...f, original, recovery };
}

test('recovery pins the physical object but keeps the original B2 locator, version and bytes', async t => {
  t.after(installOriginEnv());
  for (const update of [false, true]) {
    const f = recovered(update);
    assert.equal((await f.deploy()).providerOutcome, 'confirmed');
    assert.equal(f.writes.length, 1);
    assert.equal(f.material.receipt.artifactLocator, f.original.locator);
    assert.notEqual(f.original.locator, f.recovery.locator);
  }
  for (const change of [
    f => { f.material.sealed.archive!.recovery = null; },
    f => { f.input.ossObjectName = f.input.ossObjectName.replace('d'.repeat(64), 'c'.repeat(64)); },
    f => { f.input.archiveEvidence = f.recovery; },
    f => { f.input.ossObjectName = f.original.locator.slice('oss://archive/'.length); },
    f => { f.input.archiveEvidence!.size++; },
    f => { f.input.archiveEvidence!.versionId += '-other'; },
  ] satisfies ((f: ReturnType<typeof recovered>) => void)[]) {
    const f = recovered();
    change(f);
    await assert.rejects(f.deploy(), { providerOutcome: 'not_written' });
    assert.equal(f.writes.length, 0);
  }
  const drift = recovered(false, m => { m.sealed.archive!.recovery!.versionId = 'changed'; });
  await assert.rejects(drift.deploy(), { providerOutcome: 'not_written' });
  assert.equal(drift.writes.length, 0);
});

test('rejects mismatched original and recovery metadata before starting FC verification', async () => {
  for (const change of [
    f => { f.recovery.versionId = f.original.versionId; },
    f => { f.recovery.versionId = 'null'; },
    f => { f.recovery.locator = f.original.locator; },
    f => { f.recovery.locator = f.recovery.locator.replace('archive/', 'foreign/'); },
    f => { f.recovery.locator = f.recovery.locator.replace(f.operation.appId, randomUUID()); },
    f => { f.recovery.locator = f.recovery.locator.replace(f.operation.attemptId, randomUUID()); },
    f => { f.recovery.crc64 = '42'; },
    f => { f.recovery.digest = 'sha256:' + 'b'.repeat(64); },
    f => { f.recovery.size++; },
    f => { f.material.sealed.archive!.releaseBucket = 'other'; },
    f => { f.material.sealed.archive!.sealedVersionId = 'wrong'; },
    f => { f.material.sealed.archive!.size++; },
    f => { Reflect.deleteProperty(f.material.sealed.manifest.artifact, 'versionId'); },
    f => { Object.assign(f.material.sealed.manifest.artifact, { crc64: '456' }); },
    f => { Object.assign(f.material.sealed.manifest.artifact, { size: 0 }); },
  ] satisfies ((f: ReturnType<typeof recovered>) => void)[]) {
    const f = recovered();
    change(f);
    await assert.rejects(deploymentSource(f.operation, async () => f.material));
  }
});

test('serving readback checks the sealed version and size separately from CRC64', async t => {
  for (const change of [
    f => { f.sealed.archive!.size++; },
    f => { f.sealed.archive!.sealedVersionId = 'replaced'; },
    f => { Object.assign(f.sealed.manifest.artifact, { versionId: 'replaced' }); },
    f => { Object.assign(f.sealed.manifest.artifact, { crc64: '0457' }); },
  ] satisfies ((f: ReturnType<typeof serving>) => void)[]) {
    const f = serving(t);
    change(f);
    await assert.rejects(f.readFc(), /unavailable/);
  }
});
