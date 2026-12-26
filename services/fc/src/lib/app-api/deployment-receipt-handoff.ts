import { createHash, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import type { FunctionDeployEvidence } from '../app-platform/provider.js';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { appJwtSigningKey, assertUuid } from './runtime-types.js';

const DEV_CALLER_APP = '2599f935-4f70-4090-9a2a-71fa42362699';
const DEV_TARGET_APP = '3bfbd199-a447-4f56-888a-b5b838211225';
const DEV_TEAM = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const DEV_SHARED_ENVIRONMENT = '0f2f0e5b-119d-4507-bc38-d73374e95f30';
const MAX_WINDOW_MS = 12 * 60_000;
const SIGNATURE_CONTEXT = 'teamclu-stage-one-hangzhou-dev-deployment-receipt-v1\0';
const REVISION = /^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;

export interface DeploymentReceiptHandoffScope {
  runId: string;
  environmentId: string;
  sharedEnvironmentId: string;
  teamId: string;
  expiresAt: string;
  caller: { appId: string; attemptId: string; fcEndpoint: string; credentialId: string; credentialSha256: string };
  target: { appId: string; attemptId: string; fcEndpoint: string; keyThumbprint: string };
}

/** Inputs owned by the trusted deployment service after provider readback.
 * The role proof describes the one-run QA projection checked at that readback.
 */
export interface ProviderCheckedDeployment {
  appId: string;
  teamId: string;
  attemptId: string;
  operationId: string;
  functionName: string;
  appRevision: string;
  buildRevision: string;
  fcEndpoint: string;
  evidence: FunctionDeployEvidence;
  caller: { id: string; revision: 1; credentialSha256: string } | null;
  signingKey: { keyId: string; revision: 1; thumbprint: string } | null;
}

export interface DeploymentReceiptHandoff extends ProviderCheckedDeployment {
  version: 1;
  runId: string;
  environmentId: string;
  sharedEnvironmentId: string;
  expiresAt: string;
}

export interface SignedDeploymentReceiptHandoff {
  receipt: DeploymentReceiptHandoff;
  signature: string;
}

function invalid(): never {
  throw new Error('Invalid deployment receipt handoff');
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function hasKeys(input: unknown, ...keys: string[]): input is Record<string, unknown> {
  return isRecord(input) && Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

function matches(input: unknown, pattern: RegExp): input is string {
  return typeof input === 'string' && pattern.test(input);
}

function canonicalBytes(input: unknown, size: number): Buffer | undefined {
  if (typeof input !== 'string' || input.length !== Math.ceil(size * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(input)) return;
  const bytes = Buffer.from(input, 'base64url');
  if (bytes.length === size && bytes.toString('base64url') === input) return bytes;
}

export function qaCallerCredentialSha256(password: unknown): string {
  if (typeof password !== 'string' || !canonicalBytes(password, 32)) throw new Error('Invalid QA caller credential');
  return createHash('sha256').update(password).digest('hex');
}

function isPrivateOrigin(input: unknown): input is string {
  const canonical = privateFcTriggerUrl(input, 'cn-hangzhou');
  return canonical !== null && canonical === input;
}

/** Instantiate only with the trusted one-run configuration. The signer is
 * service-only. The isolated importer must use verify with its pinned public key.
 */
export function createDeploymentReceiptHandoff(
  scope: DeploymentReceiptHandoffScope,
  bearer?: unknown,
  now: () => number = Date.now,
) {
  let token: Buffer | undefined;
  let expires: number;
  let pinned: DeploymentReceiptHandoffScope;
  let scopeDigest: string;
  try {
    if (!hasKeys(scope, 'runId', 'environmentId', 'sharedEnvironmentId', 'teamId', 'expiresAt', 'caller', 'target') ||
        !hasKeys(scope.caller, 'appId', 'attemptId', 'fcEndpoint', 'credentialId', 'credentialSha256') ||
        !hasKeys(scope.target, 'appId', 'attemptId', 'fcEndpoint', 'keyThumbprint')) invalid();
    pinned = { ...scope, caller: { ...scope.caller }, target: { ...scope.target } };
    const { runId, environmentId, sharedEnvironmentId, teamId, expiresAt, caller, target } = pinned;
    expires = Date.parse(expiresAt);
    if (new Date(expires).toISOString() !== expiresAt || !isActive()) invalid();
    assertUuid(runId);
    assertUuid(environmentId);
    assertUuid(caller.attemptId);
    assertUuid(target.attemptId);
    assertUuid(caller.credentialId);
    if (sharedEnvironmentId !== DEV_SHARED_ENVIRONMENT || teamId !== DEV_TEAM ||
        caller.appId !== DEV_CALLER_APP || target.appId !== DEV_TARGET_APP ||
        new Set([runId, environmentId, sharedEnvironmentId]).size !== 3 ||
        caller.attemptId === target.attemptId || caller.fcEndpoint === target.fcEndpoint ||
        !matches(caller.credentialSha256, SHA256) || !canonicalBytes(target.keyThumbprint, 32) ||
        !isPrivateOrigin(caller.fcEndpoint) || !isPrivateOrigin(target.fcEndpoint)) invalid();
    token = canonicalBytes(bearer, 32);
    if (bearer !== undefined && (!token || qaCallerCredentialSha256(bearer) === caller.credentialSha256)) invalid();
    scopeDigest = createHash('sha256').update(JSON.stringify([
      runId, environmentId, sharedEnvironmentId, teamId, expiresAt,
      caller.appId, caller.attemptId, caller.fcEndpoint, caller.credentialId, caller.credentialSha256,
      target.appId, target.attemptId, target.fcEndpoint, target.keyThumbprint,
    ])).digest('hex');
  } catch {
    invalid();
  }

  function isActive(): boolean {
    const remaining = expires - now();
    return remaining > 0 && remaining <= MAX_WINDOW_MS;
  }

  function acceptsBearer(authorization: unknown): boolean {
    if (!token || !isActive() || typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
    const received = canonicalBytes(authorization.slice(7), 32);
    return received !== undefined && timingSafeEqual(token, received);
  }

  function matchesAttempt(appId: unknown, teamId: unknown, attemptId: unknown): boolean {
    const { caller, target } = pinned;
    return isActive() && teamId === pinned.teamId &&
      ((appId === caller.appId && attemptId === caller.attemptId) ||
        (appId === target.appId && attemptId === target.attemptId));
  }

  function project(input: unknown): DeploymentReceiptHandoff {
    if (!isRecord(input)) invalid();
    const { appId, teamId, attemptId, operationId, functionName, appRevision, buildRevision, fcEndpoint, evidence, caller, signingKey } = input;
    if (typeof appId !== 'string' || typeof teamId !== 'string' || typeof attemptId !== 'string' ||
        !matchesAttempt(appId, teamId, attemptId) || !matches(functionName, /^[A-Za-z0-9_-]{1,128}$/) ||
        !matches(appRevision, REVISION) || appRevision !== buildRevision || !isPrivateOrigin(fcEndpoint) ||
        !isRecord(evidence)) invalid();
    try { assertUuid(operationId); } catch { invalid(); }
    const { functionId, deployMarker, artifactKind, artifactIdentity } = evidence;
    if (!matches(functionId, /^[A-Za-z0-9_-]{1,128}$/) || !matches(deployMarker, /^[a-f0-9]{32}$/) ||
        !((artifactKind === 'fc-zip-checksum' && matches(artifactIdentity, /^[0-9]{1,20}$/)) ||
          (artifactKind === 'image-sha256' && matches(artifactIdentity, SHA256)))) invalid();

    let callerProof: DeploymentReceiptHandoff['caller'] = null;
    let signingKeyProof: DeploymentReceiptHandoff['signingKey'] = null;
    if (appId === pinned.caller.appId) {
      if (!isRecord(caller) || signingKey !== null || fcEndpoint !== pinned.caller.fcEndpoint || caller.id !== pinned.caller.credentialId ||
          caller.revision !== 1 || caller.credentialSha256 !== pinned.caller.credentialSha256) invalid();
      callerProof = { id: caller.id, revision: 1, credentialSha256: caller.credentialSha256 };
    } else {
      if (!isRecord(signingKey) || caller !== null || fcEndpoint !== pinned.target.fcEndpoint ||
          signingKey.keyId !== appJwtSigningKey(appId).keyId || typeof signingKey.keyId !== 'string' ||
          signingKey.revision !== 1 || signingKey.thumbprint !== pinned.target.keyThumbprint) invalid();
      signingKeyProof = { keyId: signingKey.keyId, revision: 1, thumbprint: signingKey.thumbprint };
    }

    return {
      version: 1, runId: pinned.runId, environmentId: pinned.environmentId, sharedEnvironmentId: pinned.sharedEnvironmentId,
      expiresAt: pinned.expiresAt, appId, teamId, attemptId, operationId, functionName, appRevision, buildRevision, fcEndpoint,
      evidence: { functionId, deployMarker, artifactKind, artifactIdentity },
      caller: callerProof, signingKey: signingKeyProof,
    };
  }

  function checkedReceipt(input: unknown): DeploymentReceiptHandoff {
    if (!hasKeys(input, 'version', 'runId', 'environmentId', 'sharedEnvironmentId', 'expiresAt', 'appId', 'teamId', 'attemptId',
      'operationId', 'functionName', 'appRevision', 'buildRevision', 'fcEndpoint', 'evidence', 'caller', 'signingKey') ||
      input.version !== 1 || input.runId !== pinned.runId || input.environmentId !== pinned.environmentId ||
      input.sharedEnvironmentId !== pinned.sharedEnvironmentId || input.expiresAt !== pinned.expiresAt ||
      !hasKeys(input.evidence, 'functionId', 'deployMarker', 'artifactKind', 'artifactIdentity') ||
      (input.caller !== null && !hasKeys(input.caller, 'id', 'revision', 'credentialSha256')) ||
      (input.signingKey !== null && !hasKeys(input.signingKey, 'keyId', 'revision', 'thumbprint'))) invalid();
    return project(input);
  }

  function signatureInput(receipt: DeploymentReceiptHandoff): Buffer {
    // Each individual receipt binds the complete A/B scope, including the peer attempt.
    return Buffer.from(SIGNATURE_CONTEXT + scopeDigest + '\0' + JSON.stringify(receipt));
  }

  return {
    isActive, acceptsBearer, matchesAttempt,
    project: (input: ProviderCheckedDeployment) => project(input),
    sign(input: ProviderCheckedDeployment, privateKey: KeyObject): SignedDeploymentReceiptHandoff {
      if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') invalid();
      const receipt = project(input);
      return { receipt, signature: sign(null, signatureInput(receipt), privateKey).toString('base64url') };
    },
    verify(envelope: unknown, publicKey: KeyObject): DeploymentReceiptHandoff {
      if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' ||
          !hasKeys(envelope, 'receipt', 'signature')) invalid();
      const signature = canonicalBytes(envelope.signature, 64);
      if (!signature) invalid();
      const receipt = checkedReceipt(envelope.receipt);
      if (!verify(null, signatureInput(receipt), publicKey, signature)) invalid();
      return receipt;
    },
  };
}
