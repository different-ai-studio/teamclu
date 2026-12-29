import {assertUuid, APP_INTERNAL_JWT_HEADER, APP_INTERNAL_JWT_ISSUER, scopedSigningKey} from './runtime-types.js';
import type {ScopedBinding} from './scoped-bindings.js';
import {isInternalApiRoute} from './stage-one.js';

/** One exact route, current grants only. The version comes from a trusted capability probe. */
export function scopedSignerConfig(version: number | undefined, target: ScopedBinding,
  grants: readonly ScopedBinding[], method: string, path: string) {
  const invalid = () => Error('invalid scoped signer configuration');
  if (version !== 2 || path === '/internal/api/v1/teamclu-readiness' || !isInternalApiRoute(method, path) || !grants.length ||
      target.role !== 'provider' || !target.keyId || !target.thumbprint ||
      !/^[\w-]{43}$/.test(target.thumbprint)) throw invalid();
  const ids = new Set<string>();
  const environments = new Set<string>();
  for (const binding of [target,...grants]) {
    const {appId,appEnvironmentId,gatewayEnvironmentId,teamId,reservationId,revision} = binding;
    for (const id of [appId,appEnvironmentId,gatewayEnvironmentId,teamId,reservationId]) assertUuid(id);
    if (revision !== 1 || teamId !== target.teamId || gatewayEnvironmentId !== target.gatewayEnvironmentId ||
        ids.has(reservationId)) throw invalid();
    ids.add(reservationId);
  }
  const callers = grants.map(b => {
    assertUuid(b.secretId);
    if (b.role !== 'caller' || environments.has(b.appEnvironmentId)) throw invalid();
    environments.add(b.appEnvironmentId);
    return {reservation_id:b.reservationId, app_id:b.appId, app_environment_id:b.appEnvironmentId};
  }).sort((a,b) => a.reservation_id.localeCompare(b.reservation_id));
  const key = scopedSigningKey(target.keyId);
  return {version:2, issuer:APP_INTERNAL_JWT_ISSUER, header:APP_INTERNAL_JWT_HEADER,
    target_app_id:target.appId, target_app_environment_id:target.appEnvironmentId,
    gateway_environment_id:target.gatewayEnvironmentId, method, path, callers,
    key_id:key.keyId, private_key_location:key.privateKeyPath, include_credential_type:false};
}
