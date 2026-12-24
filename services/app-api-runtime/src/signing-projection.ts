import { createPrivateKey, createPublicKey } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ApprovedKongSnapshot } from './kong-publisher.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { appJwtSigningKey } from './runtime-types.js';

const MAX_PEM_BYTES = 32 * 1024;
export class SigningProjectionUnavailable extends Error {
  constructor() { super('Stage 1 signing projection unavailable'); }
}

async function projectedPublicKey(directory: string, appId: string): Promise<Buffer> {
  const { filename } = appJwtSigningKey(appId);
  const target = await realpath(join(directory, filename));
  const inside = relative(directory, target);
  // Whole Kubernetes Secret mounts legitimately use in-mount symlinks.
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)) throw Error();
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const data = Buffer.alloc(MAX_PEM_BYTES + 1);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PEM_BYTES) throw Error();
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await file.read(data, size, data.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (!size || size > MAX_PEM_BYTES) throw Error();
    const pem = data.subarray(0, size);
    const privateKey = createPrivateKey({ key: pem, format: 'pem' });
    if (privateKey.asymmetricKeyType !== 'rsa') throw Error();
    return createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  } finally {
    data.fill(0);
    await file.close();
  }
}

export async function assertSigningProjection(snapshot: ApprovedKongSnapshot, metadata: unknown, signingKeyDirectory: string): Promise<void> {
  try {
    const providers = new Map(snapshot.routes.map(route => [route.targetAppId, route]));
    if (!Array.isArray(metadata) || metadata.length !== providers.size) throw Error();
    const seen = new Set<string>();
    const directory = providers.size ? await realpath(signingKeyDirectory) : signingKeyDirectory;
    for (const value of metadata) {
      const candidate = value as PublicKeyMetadata;
      if (!candidate || typeof candidate.publicKeyPem !== 'string' || candidate.publicKeyPem.length > MAX_PEM_BYTES) throw Error();
      const publicKey = validatePublicKeyMetadata(candidate);
      const route = providers.get(publicKey.appId);
      if (!route || seen.has(publicKey.appId) || publicKey.environmentId !== snapshot.environmentId ||
          publicKey.teamId !== route.teamId || publicKey.keyId !== route.keyId) throw Error();
      seen.add(publicKey.appId);
      const expected = createPublicKey(publicKey.publicKeyPem).export({ type: 'spki', format: 'der' });
      if (!(await projectedPublicKey(directory, publicKey.appId)).equals(expected)) throw Error();
    }
  } catch { throw new SigningProjectionUnavailable(); }
}
