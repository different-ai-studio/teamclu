import { createHash, createPublicKey } from 'node:crypto';
import { assertUuid, appJwtSigningKey } from './runtime-types.js';
export interface PublicKeyMetadata { environmentId: string; teamId: string; appId: string; keyId: string; revision: number; publicKeyPem: string }
/** SQL stores immutable public PEM only; standard Node crypto validates RSA and exports public JWK. */
export function validatePublicKeyMetadata(input: PublicKeyMetadata) {
  try {
    if(!input || Object.keys(input).some(k=>!['environmentId','teamId','appId','keyId','revision','publicKeyPem'].includes(k)))throw Error();
    assertUuid(input.environmentId); assertUuid(input.teamId); assertUuid(input.appId);
    if (input.revision !== 1 || input.keyId !== appJwtSigningKey(input.appId).keyId || typeof input.publicKeyPem !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(input.publicKeyPem)) throw Error();
    const key = createPublicKey(input.publicKeyPem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw Error();
    const { n, e } = key.export({ format: 'jwk' });
    const thumbprint = createHash('sha256').update(JSON.stringify({ e, kty: 'RSA', n })).digest('base64url');
    return { ...input, thumbprint, jwks: { keys: [{ kty: 'RSA', e, n, kid: input.keyId, alg: 'RS256', use: 'sig' }] } };
  } catch { throw Error('invalid v1 public key metadata'); }
}
