/** Canonical service-only contracts. Never return plaintext snapshot inputs to business APIs. */
export const APP_INTERNAL_JWT_ISSUER = 'teamclu-app-internal-kong';
export const APP_INTERNAL_JWT_HEADER = 'X-TeamClu-Origin-Token';
export const APP_JWT_SECRET_DIRECTORY = '/run/secrets/app-jwt';
export const APP_API_OWNER_TAG = 'teamclu-app-api-stage-one';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Reject aliases rather than silently changing identity/AAD spelling. */
export function assertUuid(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) throw Error('canonical UUID required');
}
export function appJwtSigningKey(appId: string): { keyId: string; filename: string; privateKeyPath: string } {
  assertUuid(appId);
  const keyId = `${appId}-v1`;
  return { keyId, filename: keyId, privateKeyPath: `${APP_JWT_SECRET_DIRECTORY}/${keyId}` };
}
export function environmentOwnerTags(environmentId: string): string[] {
  assertUuid(environmentId);
  return [APP_API_OWNER_TAG, `teamclu-app-api-env-${environmentId}`];
}
/** Only construct after service authentication, never from a business request body. */
export interface ServiceIdentity { environmentId: string; serviceId: string }
export function assertServiceEnvironment(identity: ServiceIdentity, environmentId: string): void {
  assertUuid(environmentId);
  if (!identity || identity.environmentId !== environmentId || !/^[A-Za-z0-9._-]{1,100}$/.test(identity.serviceId)) throw Error('service access denied');
}
export interface CredentialMetadata { appId: string; revision: number; deployedRevision: number | null }
export interface CallerBinding {
  secretId?: string;
  appEnvironmentId?: string;
  encryptionVersion?: number;
}
export interface CallerRow {
  secret_id?: string | null;
  app_environment_id?: string | null;
  id: string; environment_id: string; team_id?: string; app_id: string; username: string;
  secret_kind: string; credential_revision: number; deployed_revision: number | null;
  deployed_app_revision?: string | null;
}
export interface RuntimeJob {
  scoped_required?: boolean; publisher_snapshot_hash?: string | null;
  id: string; environment_id: string; team_id: string; app_id: string; generation: number;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'superseded';
  lease_token: string | null; lease_owner: string | null; lease_until: string | null;
  error_code: string | null; created_at: string;
}
export type ServiceRpc = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** V2 names are opaque, immutable, and never derived from an App or a supplied path. */
export function scopedSigningKey(keyId: string) {
  if (typeof keyId !== 'string' || !keyId.startsWith('v2-')) throw Error('invalid scoped key');
  assertUuid(keyId.slice(3));
  return {keyId, filename: keyId, privateKeyPath: APP_JWT_SECRET_DIRECTORY + '/' + keyId};
}
