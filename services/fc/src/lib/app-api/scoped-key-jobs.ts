import {createHash, createPublicKey} from 'node:crypto';
import {isBindingRevision} from '../app-environments/access.js';
import type {SnapshotTransaction} from '../app-environments/snapshot.js';
import type {ScopedBinding} from './scoped-bindings.js';
import {assertUuid, scopedSigningKey} from './runtime-types.js';

export type ScopedKeyJob = Pick<ScopedBinding, 'gatewayEnvironmentId'|'teamId'|'appId'|'appEnvironmentId'|'reservationId'|'revision'> & {
  role: 'provider'; jobId: string; keyId: string; generation: string;
};
export type ScopedPublicKey = { keyId: string; reservationId: string; thumbprint: string; publicKeyPem: string };
export type ScopedProvider = { binding: ScopedBinding; key: ScopedPublicKey };
const invalid = () => Error('invalid scoped provider');
function provider(b: ScopedBinding) {
  for (const id of [b.gatewayEnvironmentId,b.teamId,b.appId,b.appEnvironmentId,b.reservationId]) assertUuid(id);
  if (b.role !== 'provider' || b.revision !== 1) throw invalid();
}

/** The reservation precedes the provider row. Only the writer receives a lease. */
export async function reserveScopedKey(tx: SnapshotTransaction, binding: ScopedBinding & {expectedGeneration:string; expectedBindingRevision:string}): Promise<ScopedKeyJob> {
  const b = {...binding};
  provider(b);
  if (!isBindingRevision(b.expectedGeneration) || !isBindingRevision(b.expectedBindingRevision)) throw invalid();
  const {rows} = await tx.query('select amux.app_api_reserve_scoped_key($1,$2,$3,$4,$5,$6,$7,$8) as job',
    [b.gatewayEnvironmentId,b.teamId,b.appId,b.appEnvironmentId,b.reservationId,b.revision,
      b.expectedGeneration,b.expectedBindingRevision]);
  const job = rows[0]?.job as ScopedKeyJob;
  if (rows.length !== 1 || !job || !isBindingRevision(job.generation) ||
      Object.keys(job).length !== 10 || (b.keyId !== undefined && job.keyId !== b.keyId)) throw invalid();
  for (const field of ['gatewayEnvironmentId','teamId','appId','appEnvironmentId','reservationId','revision','role'] as const) {
    if (job[field] !== b[field]) throw invalid();
  }
  assertUuid(job.jobId);
  scopedSigningKey(job.keyId);
  return Object.freeze({...job});
}

export function scopedProviderJwks({binding:b,key}: ScopedProvider) {
  provider(b);
  scopedSigningKey(key.keyId);
  if (b.keyId !== key.keyId || key.reservationId !== b.reservationId || key.thumbprint !== b.thumbprint ||
      typeof key.publicKeyPem !== 'string' || key.publicKeyPem.length > 4096 ||
      !key.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----\n')) throw invalid();
  const pub = createPublicKey(key.publicKeyPem);
  if (pub.asymmetricKeyType !== 'rsa' || pub.asymmetricKeyDetails?.modulusLength !== 3072 ||
      pub.export({type:'spki',format:'pem'}) !== key.publicKeyPem) throw invalid();
  const {e,n} = pub.export({format:'jwk'});
  const thumbprint = createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
  if (thumbprint !== key.thumbprint) throw invalid();
  return {keys:[{e,n,kty:'RSA',kid:key.keyId,use:'sig',alg:'RS256'}]};
}

export async function readScopedPublicKey(tx: SnapshotTransaction, binding: ScopedBinding): Promise<ScopedPublicKey> {
  const b = {...binding};
  provider(b);
  const {rows} = await tx.query('select amux.app_api_scoped_public_key($1,$2,$3) as material',
    [b.gatewayEnvironmentId,b.appId,b.appEnvironmentId]);
  const key = rows[0]?.material as ScopedPublicKey;
  if (rows.length !== 1 || !key || Object.keys(key).length !== 4) throw invalid();
  scopedProviderJwks({binding:b,key});
  return Object.freeze({...key});
}
