import { type KongPublicationAdmin } from './kong-publication.js';
import type { ScopedBinding } from './scoped-bindings.js';
import { assertUuid, scopedSigningKey } from './runtime-types.js';

export type ScopedWithdrawalBinding = Pick<
  ScopedBinding,
  'gatewayEnvironmentId' | 'appId' | 'appEnvironmentId' | 'role' | 'reservationId' | 'revision'
> & { secretId?: string | null; keyId?: string | null; thumbprint?: string | null };

function validate(admin: KongPublicationAdmin, b: ScopedWithdrawalBinding) {
  for (const id of [b.gatewayEnvironmentId, b.appId, b.appEnvironmentId, b.reservationId]) assertUuid(id);
  if (b.gatewayEnvironmentId !== admin.environmentId || b.revision !== 1 || !admin.checkScopedWithdrawal)
    throw Error('invalid scoped withdrawal');
  if (b.role === 'caller') {
    assertUuid(b.secretId);
    if (b.keyId != null || b.thumbprint != null) throw Error('invalid scoped caller');
  } else {
    if (b.role !== 'provider' || b.secretId != null || (b.thumbprint != null && !/^[\w-]{43}$/.test(b.thumbprint)))
      throw Error('invalid scoped provider');
    scopedSigningKey(b.keyId!);
  }
}

/** A fresh reader must prove absence independently of the writer and its responses. */
export async function verifyScopedWithdrawal(admin: KongPublicationAdmin, binding: ScopedWithdrawalBinding) {
  const b = structuredClone(binding);
  validate(admin, b);
  await admin.checkScopedWithdrawal!(b);
}
