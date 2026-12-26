import { createHash, createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';
import type { DeploymentReceiptHandoff } from './deployment-receipt-handoff.js';
import { validatePublicKeyMetadata } from './public-keys.js';
import { APP_INTERNAL_JWT_ISSUER } from './runtime-types.js';

const CALLER = '2599f935-4f70-4090-9a2a-71fa42362699';
const TARGET = '3bfbd199-a447-4f56-888a-b5b838211225';
const PATH = '/internal/api/v1/stage-one-qa';
const RS_HEADER = 'X-TeamClu-Origin-Token';
const NATIVE_HEADER = 'X-Teamclu-Origin-Authorization';
const MAX_RESPONSE_BYTES = 2048;
const MAX_PROBE_MS = 12_000;

declare const readinessBrand: unique symbol;
export type QaTargetReadinessProof = { readonly [readinessBrand]: true };
const issuedProofs = new WeakMap<object, { receiptHash: string; expiresAt: number }>();

function receiptHash(receipt: DeploymentReceiptHandoff): string {
  return createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
}

export function assertQaTargetReadiness(
  proof: unknown, receipt: DeploymentReceiptHandoff, now: () => number = Date.now,
): string {
  const issued = typeof proof === 'object' && proof !== null ? issuedProofs.get(proof) : undefined;
  if (!issued || issued.receiptHash !== receiptHash(receipt) || !(now() < issued.expiresAt)) {
    throw Error('QA target readiness proof unavailable');
  }
  return issued.receiptHash;
}

async function responseText(response: Response): Promise<string> {
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw Error();
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Operates on a verified target receipt inside the isolated acceptance process. */
export async function verifyQaTargetReadiness(
  receipt: DeploymentReceiptHandoff,
  { bSigningPrivateKey, nativeOriginToken, fetcher = fetch, now = Date.now }:
    { bSigningPrivateKey: KeyObject; nativeOriginToken: string; fetcher?: typeof fetch; now?: () => number },
): Promise<QaTargetReadinessProof> {
  try {
    const receiptExpires = Date.parse(receipt.expiresAt);
    const started = now();
    const origin = new URL(receipt.fcEndpoint);
    if (receipt.appId !== TARGET || receipt.caller !== null || !receipt.signingKey ||
        origin.origin !== receipt.fcEndpoint || !/^https:\/\/[a-z0-9-]+\.cn-hangzhou-vpc\.fcapp\.run$/.test(origin.origin) ||
        bSigningPrivateKey.type !== 'private' || bSigningPrivateKey.asymmetricKeyType !== 'rsa') throw Error();
    const key = validatePublicKeyMetadata({
      environmentId: receipt.environmentId, teamId: receipt.teamId, appId: TARGET,
      keyId: receipt.signingKey.keyId, revision: receipt.signingKey.revision,
      publicKeyPem: createPublicKey(bSigningPrivateKey).export({ type: 'spki', format: 'pem' }).toString(),
    });
    if (key.thumbprint !== receipt.signingKey.thumbprint || nativeOriginToken.length > 2048 ||
        decodeProtectedHeader(nativeOriginToken).alg !== 'HS256') throw Error();
    const native = decodeJwt(nativeOriginToken);
    const issuedAt = Math.floor(started / 1000);
    if (native.appId !== TARGET || native.originHost !== origin.hostname ||
        typeof native.iat !== 'number' || typeof native.exp !== 'number' ||
        !Number.isInteger(native.iat) || !Number.isInteger(native.exp) ||
        native.iat > issuedAt || native.exp <= issuedAt || native.exp - native.iat > 60) throw Error();

    const end = Math.min(receiptExpires, native.exp * 1000, started + MAX_PROBE_MS);
    if (!(end > started)) throw Error();
    const signed = await new SignJWT({ consumername: CALLER })
      .setProtectedHeader({ alg: 'RS256', kid: key.keyId, typ: 'JWT' })
      .setIssuer(APP_INTERNAL_JWT_ISSUER).setAudience(TARGET).setJti(randomUUID())
      .setIssuedAt(issuedAt).setExpirationTime(Math.floor(Math.min(receiptExpires, native.exp * 1000) / 1000))
      .sign(bSigningPrivateKey);

    async function probe(nativeHeader?: string, appHeader?: string) {
      const remaining = end - now();
      if (!(remaining > 0)) throw Error();
      const headers: Record<string, string> = {};
      if (nativeHeader) headers[NATIVE_HEADER] = `Bearer ${nativeHeader}`;
      if (appHeader) headers[RS_HEADER] = appHeader;
      const response = await fetcher(origin.origin + PATH, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(Math.ceil(remaining)),
      });
      if (response.redirected) throw Error();
      const text = await responseText(response);
      if (!(now() < end)) throw Error();
      return { response, text, body: parseObject(text) };
    }

    const allowed = await probe(nativeOriginToken, signed);
    if (allowed.response.status !== 200 || allowed.body?.ok !== true ||
        allowed.body.callerAppId !== CALLER || allowed.body.targetAppId !== TARGET ||
        allowed.body.publicKeyThumbprint !== key.thumbprint || allowed.body.basicCredentialsAbsent !== true) throw Error();
    for (const appToken of [undefined, 'invalid.jwt.value']) {
      const denied = await probe(nativeOriginToken, appToken);
      if (denied.response.status !== 401 || denied.body?.ok !== false) throw Error();
    }
    const nativeDenied = await probe(undefined, signed);
    const diagnostic = nativeDenied.body?.errorMessage ?? nativeDenied.body?.message ?? nativeDenied.text;
    if (nativeDenied.response.status !== 400 || !nativeDenied.response.headers.get('x-fc-request-id') ||
        typeof diagnostic !== 'string' || !/\bjwt token is missing\b/i.test(diagnostic)) throw Error();

    const proof = Object.freeze({}) as QaTargetReadinessProof;
    issuedProofs.set(proof, { receiptHash: receiptHash(receipt), expiresAt: Math.min(receiptExpires, native.exp * 1000) });
    return proof;
  } catch {
    throw Error('QA target readiness probe failed');
  }
}
