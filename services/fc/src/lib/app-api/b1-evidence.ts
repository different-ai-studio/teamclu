import type { ServingSelection, SwitchReceipt } from '../app-environments/fc-switch.js';
import type { ScopedAttempt } from './scoped-projection.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ReleaseManifest, SourcePin } from '../repository-contract.js';
import { isZipArtifact, validArchiveSource, type ZipArtifact } from '../app-environments/archive-evidence.js';
import { isBindingRevision } from '../app-environments/access.js';
import type { EnvironmentSnapshot } from '../app-environments/snapshot.js';
import { matchServing, validSourcePin, type ServingFacts } from './b1-serving.js';
import { assertUuid } from './runtime-types.js';
import type { ScopedBinding } from './scoped-bindings.js';
import type { ServingBinding } from './scoped-fc-readback.js';
import { ScopedWriteRejected, type ScopedDeploymentSource } from './scoped-finalize.js';
import type { Scope } from './scoped-observer.js';

export type OperationKey = {
  teamId: string; appId: string; appEnvironmentId: string; operationId: string;
  generation: string; bindingRevision: string; attemptId: string;
};

// Independent B2 attempt evidence. Only B2 may seal a release or promote it to current.
type AttemptReceipt = {
  appEnvironmentId: string; attemptId: string; releaseId: string; artifactDigest: string; status: string;
  artifactLocator: string; manifestDigest: string; configRef: string | null;
};

// A projection of the separately sealed release and immutable deployment link.
// The loader must verify the manifest digest and derive SHA and CRC64 from the
// same pinned bytes. A CRC read from the mutable stage alone is not proof.
type SealedRelease = NonNullable<ServingFacts['release']> & {
  configRef: string | null;
  manifest: Pick<ReleaseManifest, 'source' | 'artifact'>;
  archive: null | {
    stageBucket: string; stageKey: string; versionId: string; releaseBucket: string;
    versionSource?: 'sealed';
    archiveChecksum: string; digest: string; sealedVersionId: string; size: number;
    // The trusted loader selects the exact B2 recovery row for this release,
    // environment and attempt. Null means dispatch the original object.
    recovery: ZipArtifact | null;
  };
};

export type OperationMaterial = NonNullable<Awaited<ReturnType<ScopedDeploymentSource['read']>>> & {
  sealed: SealedRelease;
  operation: OperationKey;
  source: SourcePin;
  receipt: AttemptReceipt;
};

// B2 persists the sealed version, not the version of the mutable staging
// object. Its SQL loader authenticates the full manifest digest and recovery
// audit. Never try to reconstruct staging metadata by reading a later HEAD.
export function sealedRelease(id: string, manifest: ReleaseManifest, manifestDigest: string,
  configRef: string | null, stageKey: string | null, recovery: ZipArtifact | null): SealedRelease {
  const { source: { appId }, artifact } = manifest;
  const seal = { id, appId, manifest, manifestDigest, configRef };
  if (artifact.kind === 'container') {
    if (stageKey !== null || recovery !== null) throw Error('Unexpected archive');
    return { ...seal, archive: null };
  }
  if (!isZipArtifact(artifact) || !stageKey) throw Error('Missing sealed archive');
  const bucket = artifact.locator.split('/')[2];
  return { ...seal, archive: {
    stageBucket: bucket, stageKey, versionSource: 'sealed', versionId: artifact.versionId,
    releaseBucket: bucket, archiveChecksum: artifact.crc64, sealedVersionId: artifact.versionId,
    digest: artifact.digest, size: artifact.size, recovery,
  } };
}

function matchesSeal(sealed: SealedRelease, receipt: AttemptReceipt, source: SourcePin) {
  const { appId, appEnvironmentId } = source;
  const { artifact } = sealed.manifest;
  const { locator, digest } = artifact;
  if (sealed.id !== receipt.releaseId || sealed.appId !== appId ||
      sealed.configRef !== receipt.configRef ||
      !(sealed.configRef === null || (typeof sealed.configRef === 'string' && sealed.configRef.trim())) ||
      sealed.manifestDigest !== receipt.manifestDigest || typeof sealed.manifestDigest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(sealed.manifestDigest) ||
      !isDeepStrictEqual(sealed.manifest.source, source) || digest !== receipt.artifactDigest ||
      typeof locator !== 'string' || locator !== receipt.artifactLocator) return false;

  if (artifact.kind === 'container') {
    return sealed.archive === null && isDeepStrictEqual(artifact, { kind: 'container', locator, digest }) &&
      /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/.test(locator) &&
      !/(^|\/)\.{1,2}(\/|$)/.test(locator) && locator.endsWith('@' + digest);
  }
  if (!isZipArtifact(artifact) || !sealed.archive) return false;
  const { stageBucket, stageKey, versionId, releaseBucket, archiveChecksum, sealedVersionId, size, recovery } = sealed.archive;
  const { attemptId } = receipt;
  if (sealed.archive.digest !== digest || archiveChecksum !== artifact.crc64 ||
      sealedVersionId !== artifact.versionId || size !== artifact.size ||
      typeof versionId !== 'string' || !/^[!-~]{1,1024}$/.test(versionId) || versionId === 'null' ||
      typeof stageBucket !== 'string' || stageBucket !== releaseBucket ||
      (stageKey !== `env-deployments/${appEnvironmentId}/${attemptId}/code.zip` &&
       stageKey !== `apps/${appId}/deploys/${attemptId}/code.zip`)) return false;
  const root = `oss://${releaseBucket}/`;
  if (sealed.archive.versionSource === 'sealed') {
    if (versionId !== sealedVersionId || !validArchiveSource(releaseBucket, locator.slice(root.length), artifact,
      { appId, attemptId })) return false;
  } else {
    const id = createHash('sha256').update(JSON.stringify([stageBucket, stageKey, versionId])).digest('hex');
    if (locator !== root + `app-releases/${appId}/${attemptId}/${id}/code.zip`) return false;
  }
  if (recovery === null) return true;
  return isZipArtifact(recovery) && recovery.locator !== locator && recovery.versionId !== sealedVersionId &&
    validArchiveSource(releaseBucket, recovery.locator.slice(root.length), recovery, { appId, attemptId }) &&
    recovery.digest === digest && recovery.crc64 === archiveChecksum && recovery.size === size;
}

function matchesOperation(key: OperationKey, material: OperationMaterial) {
  const { operation, source, target, receipt, sealed } = material;
  const { teamId, appId, appEnvironmentId, operationId, generation, bindingRevision, attemptId } = key;
  for (const id of [teamId, appId, appEnvironmentId, operationId, attemptId, receipt.releaseId]) assertUuid(id);
  return operationId !== attemptId && isBindingRevision(generation) && isBindingRevision(bindingRevision) &&
    isDeepStrictEqual(operation, key) && validSourcePin(source, appId, appEnvironmentId) &&
    source.bindingRevision === bindingRevision && source.commitSha === target.gitCommitSha &&
    target.teamId === teamId && target.appId === appId && target.appEnvironmentId === appEnvironmentId &&
    target.generation === generation && target.attemptId === attemptId &&
    receipt.status === 'running' && receipt.appEnvironmentId === appEnvironmentId && receipt.attemptId === attemptId &&
    typeof target.revision === 'string' && /^sha256:[a-f0-9]{64}$/.test(target.revision) &&
    receipt.artifactDigest === target.revision && matchesSeal(sealed, receipt, source) &&
    (sealed.archive
      ? target.image === null && target.artifactKey === sealed.archive.stageKey &&
        target.sealedArchive?.locator === receipt.artifactLocator && target.sealedArchive.digest === target.revision
      : target.sealedArchive === undefined && target.artifactKey === null && target.image === sealed.manifest.artifact.locator);
}

/** The trusted loader rechecks the lease and reads all credentials in one fence.
 * Pin before finalize, then recheck on both preparation and the FC write guard. */
export async function deploymentSource(
  key: OperationKey,
  read: (signal?: AbortSignal) => Promise<OperationMaterial | null>,
): Promise<ScopedDeploymentSource & {
  physicalArchive?: Pick<ZipArtifact, 'versionId' | 'size'>;
  checkedArchiveChecksum(bucket: string, key: string, actual: string | undefined, original: ZipArtifact | undefined): string | undefined;
}> {
  const pinned = { ...key };
  async function snapshot(signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      const raw = await read(signal);
      if (!raw || !validSourcePin(raw.source, pinned.appId, pinned.appEnvironmentId) ||
          !validSourcePin(raw.sealed.manifest.source, pinned.appId, pinned.appEnvironmentId)) return null;
      const material = structuredClone(raw);
      if (!signal?.aborted && matchesOperation(pinned, material)) return material;
    } catch {
      // Do not surface credential details or database errors.
    }
    return null;
  }
  const first = await snapshot();
  if (!first) throw new ScopedWriteRejected(409, 'app_runtime_identity_unverified', 'Scoped deployment could not be verified');
  // One source per finalize. prepareScopedDeployment reads before OSS and
  // again in prepareWrite. Missing checksum wiring must also block that write.
  const { archive } = first.sealed;
  let phase: 'prepare' | 'checksum' | 'write' | 'closed' = 'prepare';
  return {
    target: structuredClone(first.target),
    ...(archive && { physicalArchive: {
      versionId: archive.recovery?.versionId ?? archive.sealedVersionId, size: archive.size,
    } }),
    checkedArchiveChecksum(bucket, key, actual, original) {
      if (phase !== 'checksum' || !archive || bucket !== archive.releaseBucket ||
          typeof key !== 'string' || `oss://${bucket}/${key}` !== (archive.recovery?.locator ?? first.receipt.artifactLocator) ||
          !isDeepStrictEqual(original, first.sealed.manifest.artifact) || actual !== archive.archiveChecksum) {
        phase = 'closed';
        return undefined;
      }
      phase = 'write';
      return actual;
    },
    async read(signal) {
      const preparing = phase === 'prepare';
      if (!preparing && phase !== 'write') return null;
      phase = 'closed';
      const current = await snapshot(signal);
      if (!current || !isDeepStrictEqual(first, current)) return null;
      if (preparing) phase = archive ? 'checksum' : 'write';
      const { target, callers, providers, apigTargets, originSecret } = current;
      return { target, callers, providers, ...(apigTargets && { apigTargets }), ...(originSecret && { originSecret }) };
    },
  };
}

export type ServingEvidence = {
  sealed: SealedRelease;
  snapshot: Pick<EnvironmentSnapshot, 'teamId' | 'appId' | 'appEnvironmentId' | 'currentDeploymentId' |
    'lifecycle' | 'frozen' | 'generation' | 'bindingRevision' | 'revision'>;
  // Fresh readScopedBinding results for the requested gateway in this same
  // transaction. Its SQL joins scoped placements and effective identities.
  scopedBindings: readonly ScopedBinding[];
  facts: ServingFacts; expected: ServingFacts; binding: ServingBinding; receipt: AttemptReceipt;
};

// A failed deploy advances the environment generation while the older verified
// deployment keeps serving. Access changes can also advance bindingRevision.
function currentSnapshot(snapshot: ServingEvidence['snapshot'], facts: ServingFacts) {
  const { appId, appEnvironmentId } = facts.scope;
  const { generation, bindingRevision, currentDeploymentId } = snapshot;
  return snapshot.teamId === facts.teamId && snapshot.appId === appId &&
    snapshot.appEnvironmentId === appEnvironmentId && snapshot.lifecycle === 'active' && snapshot.frozen === false &&
    currentDeploymentId === facts.currentDeploymentId &&
    isBindingRevision(generation) && BigInt(generation) >= BigInt(facts.deployment.generation) &&
    isBindingRevision(bindingRevision) && BigInt(bindingRevision) >= BigInt(facts.source.bindingRevision) &&
    snapshot.revision === JSON.stringify([1, appId, appEnvironmentId, bindingRevision, generation, currentDeploymentId]);
}

// The B1 snapshot gateway list covers legacy ready enrollments only. Match
// each deployed role on this gateway against the current scoped reservation.
function currentIdentities(current: readonly ScopedBinding[], live: ServingBinding, scope: Scope) {
  const deployed = [...live.callers, ...live.providers]
    .map(entry => entry.binding).filter(b => b.gatewayEnvironmentId === scope.gatewayEnvironmentId);
  // Before the first grant, require the platform placement for this provider.
  const enrolled = live.originSecret && live.originGatewayEnvironmentId === scope.gatewayEnvironmentId;
  if (!Array.isArray(current) || (!deployed.length && !enrolled && !live.apigTargets?.includes(scope.gatewayEnvironmentId)) || current.length !== deployed.length ||
      new Set(current.map(b => b.role)).size !== current.length) return false;
  return deployed.every(b => b.teamId === live.teamId && b.appId === scope.appId &&
    b.appEnvironmentId === scope.appEnvironmentId &&
    isDeepStrictEqual(b, current.find(identity => identity.role === b.role)));
}

/** Read the verified current deployment, independent of the latest deployment attempt.
 * The caller still must check the protected trigger and GetFunction via createScopedFcReadback. */
export function servingReader(load: (scope: Scope, signal: AbortSignal) => Promise<ServingEvidence | null>) {
  return async (scope: Scope, signal: AbortSignal): Promise<ServingBinding | null> => {
    try {
      signal.throwIfAborted();
      const requested = { ...scope };
      const evidence = await load({ ...requested }, signal);
      if (!evidence || signal.aborted) return null;
      const { facts, expected } = evidence;
      if (!matchServing(facts, expected) || !isDeepStrictEqual(requested, facts.scope)) return null;
      const snapshot = structuredClone(evidence.snapshot);
      if (!currentSnapshot(snapshot, facts)) return null;
      const binding = structuredClone(evidence.binding);
      if (!currentIdentities(evidence.scopedBindings, binding, requested)) return null;
      const receipt = structuredClone(evidence.receipt);
      if (!validSourcePin(evidence.sealed.manifest.source, requested.appId, requested.appEnvironmentId)) return null;
      const sealed = structuredClone(evidence.sealed);
      const { appId, appEnvironmentId } = requested;
      const { id, generation, gitSha, releaseId, artifactDigest } = facts.deployment;
      const { artifact, receipt: fc } = binding;
      if (!matchesSeal(sealed, receipt, facts.source) || sealed.configRef !== facts.deployment.configRef ||
          sealed.manifestDigest !== facts.release!.manifestDigest ||
          receipt.status !== 'succeeded' || receipt.appEnvironmentId !== appEnvironmentId ||
          receipt.attemptId !== id || receipt.releaseId !== releaseId || receipt.artifactDigest !== artifactDigest ||
          binding.state !== 'serving' || binding.teamId !== facts.teamId || binding.appId !== appId ||
          binding.appEnvironmentId !== appEnvironmentId || binding.deploymentId !== id ||
          binding.snapshotRevision !== snapshot.revision ||
          !Array.isArray(artifact) || artifact.length !== 4 || artifact[0] !== generation ||
          artifact[1] !== artifactDigest || artifact[3] !== gitSha ||
          (sealed.archive
            ? fc.artifactKind !== 'fc-zip-checksum' || fc.artifactIdentity !== sealed.archive.archiveChecksum
            : fc.artifactKind !== 'image-sha256' || 'sha256:' + fc.artifactIdentity !== artifactDigest)) return null;
      return binding;
    } catch {
      return null;
    }
  };
}

export type SelectedEndpoint = {
  evidence: ServingEvidence;
  // Independent T6 read. The operation owns the selection generation, not
  // necessarily the deployment (rollback may even select the same bytes).
  committed: {
    phase: string; status: string; environmentId: string; functionId: string;
    deploymentId: string; versionId: string; bindingRevision: string; result: SwitchReceipt | null;
  };
  selection: ServingSelection;
};

export async function matchesSelectedEndpoint(endpoint: SelectedEndpoint, attempt: ScopedAttempt, side: 'caller' | 'target') {
  const { committed, evidence, selection } = endpoint;
  const { result } = committed;
  if (committed.phase !== 'succeeded' || committed.status !== 'serving' || !result ||
      !Number.isFinite(Date.parse(result.observedAt)) || typeof result.to !== 'string' || !/^[1-9]\d*$/.test(result.to) ||
      !isBindingRevision(result.generation) || !isBindingRevision(committed.bindingRevision)) return false;
  assertUuid(result.operationId);
  const identity = attempt[side];
  const { appId, appEnvironmentId, gatewayEnvironmentId } = identity;
  const live = await servingReader(async () => evidence)({ appId, appEnvironmentId, gatewayEnvironmentId }, new AbortController().signal);
  if (!live || live.teamId !== attempt.teamId || live.deploymentId !== attempt[`${side}DeploymentId`] ||
      live.snapshotRevision !== attempt[`${side}Revision`] || evidence.snapshot.generation !== attempt[`${side}Generation`] ||
      !isDeepStrictEqual(live.artifact, attempt[`${side}Artifact`]) ||
      !evidence.scopedBindings.some(binding => isDeepStrictEqual(binding, identity))) return false;
  if (side === 'caller') {
    const caller = live.callers.find(c => isDeepStrictEqual(c.binding, identity));
    if (!caller || !isDeepStrictEqual(caller.secret, attempt.callerSecret) ||
        attempt.callerSecret.revoked_at !== null || !caller.targets.includes(attempt.gatewayHost)) return false;
  } else if (live.upstreamOrigin !== attempt.upstreamOrigin ||
      !live.providers.some(p => isDeepStrictEqual(p.binding, identity) && isDeepStrictEqual(p.key, attempt.targetPublicKey))) return false;
  const { deployment } = evidence.facts;
  const expected: ServingSelection = {
    environmentId: appEnvironmentId, operationId: result.operationId, selectionGeneration: result.generation,
    deploymentId: deployment.id, deploymentGeneration: deployment.generation, releaseId: deployment.releaseId,
    functionId: live.receipt.functionId, versionId: result.to, bindingRevision: evidence.snapshot.bindingRevision,
  };
  return committed.environmentId === appEnvironmentId && committed.functionId === live.receipt.functionId &&
    typeof committed.functionId === 'string' && !!committed.functionId.trim() &&
    committed.versionId === result.to && committed.deploymentId === live.deploymentId &&
    committed.bindingRevision === evidence.snapshot.bindingRevision && result.servingDeploymentId === live.deploymentId &&
    BigInt(deployment.generation) <= BigInt(result.generation) && BigInt(result.generation) <= BigInt(evidence.snapshot.generation) &&
    isDeepStrictEqual(selection, expected);
}
