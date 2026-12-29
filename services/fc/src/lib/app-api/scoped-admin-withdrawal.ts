import { pruneScopedRoutes, type KongPublicationAdmin } from './kong-publication.js';
import type { ScopedRoute } from './kong-route-spec.js';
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

/** Only a complete current manifest can authorize a destructive pass. The caller
 * owns the lease through readback and must separately observe serving proxies. */
export async function withdrawScopedBinding(
  admin: KongPublicationAdmin,
  current: () => Promise<void>,
  routes: ScopedRoute[],
  binding: ScopedWithdrawalBinding,
) {
  const b = structuredClone(binding),
    desired = structuredClone(routes);
  validate(admin, b);
  if (
    desired.some((r) =>
      [r.target, ...r.callers].some(
        (ref) =>
          ref.reservationId === b.reservationId ||
          (b.role === 'caller' ? ref.secretId === b.secretId : ref.keyId === b.keyId),
      ),
    )
  )
    throw Error('scoped binding still authorized');
  await current();
  if (b.role === 'caller' || b.thumbprint != null) {
    await pruneScopedRoutes(admin, current, desired);
    await current();
    await admin.checkScopedWithdrawal!(b, current);
  }
  await current();
  await verifyScopedWithdrawal(admin, b);
  await current();
}
