import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { seal, open, openScoped, requireAppSecretsEncryptionKey, secretModeEnabled, sealV2, type SecretRow } from '../provisioning/environment-secrets.js';
import { assertUuid, assertServiceEnvironment, type CallerBinding, type CallerRow, type CredentialMetadata, type ServiceIdentity, type ServiceRpc } from './runtime-types.js';
export function callerCredentialKind(environmentId: string, appId: string): string {
  assertUuid(environmentId); assertUuid(appId);
  return `app_api_caller:${environmentId}:${appId}:v1`;
}
export function sealedCallerCandidate(environmentId: string, appId: string, appEnvironmentId: string | null, env: NodeJS.ProcessEnv) {
  const kind = callerCredentialKind(environmentId, appId);
  const password = randomBytes(32).toString('base64url');
  if (appEnvironmentId === null) return { ciphertext: seal(kind, password, env) };
  assertUuid(appEnvironmentId);
  const secretId = randomUUID();
  return { appEnvironmentId, secretId, ciphertext: sealV2({ appId, appEnvironmentId, kind }, secretId, password, env) };
}

/** Internal envelope carried only in the RPC's opaque candidate field. SQL rechecks
 * the mode and fixed environment under lock before inserting either row. */
export async function sealedCallerCandidates(
  admin: { from(table: string): any }, environmentId: string, appIds: string[], env = process.env,
): Promise<Record<string, string>> {
  if (!appIds.length) return {};
  // Check global configuration uniformly, even if none of the requested
  // callers has an initial environment yet.
  requireAppSecretsEncryptionKey(env);
  const enabled = await secretModeEnabled(admin);
  const fixed = new Map<string, string>();
  if (enabled) {
    const { data, error } = await admin.from('app_environment_migrations')
      .select('app_id,initial_environment_id').in('app_id', appIds);
    if (error || !Array.isArray(data)) throw Error('credential unavailable');
    for (const row of data) {
      assertUuid(row.initial_environment_id);
      if (fixed.has(row.app_id)) throw Error('credential unavailable');
      fixed.set(row.app_id, row.initial_environment_id);
    }
  }
  // Only the transaction may disclose a missing binding, after authorization.
  // Never synthesize a V1 candidate for an unbound app while V2 is enabled.
  const eligible = enabled ? appIds.filter(appId => fixed.has(appId)) : appIds;
  return Object.fromEntries(eligible.map(appId => {
    const id = fixed.get(appId);
    const value = sealedCallerCandidate(environmentId, appId, id ?? null, env);
    return [appId, enabled ? 'v2:' + JSON.stringify(value) : value.ciphertext];
  }));
}

/** SQL has already verified the full reference, revision and revocation. Bare
 * V1 remains necessary for the immutable publisher source hash. */
export function openCaller(environmentId: string, appId: string, row: CallerBinding & {
  secretKind: string; ciphertext: string;
}, env = process.env): string {
  const kind = callerCredentialKind(environmentId, appId);
  if (kind !== row.secretKind) throw Error('credential unavailable');
  if (!('secretId' in row || 'appEnvironmentId' in row || 'encryptionVersion' in row)) {
    return open(kind, row.ciphertext, env);
  }
  const { secretId, appEnvironmentId, encryptionVersion } = row;
  assertUuid(secretId); assertUuid(appEnvironmentId);
  if (encryptionVersion !== 1 && encryptionVersion !== 2) throw Error('credential unavailable');
  return openScoped({ appId, appEnvironmentId, kind }, {
    id: secretId, app_id: appId, app_environment_id: appEnvironmentId, kind, ciphertext: row.ciphertext,
    encryption_version: encryptionVersion, credential_revision: 1, revoked_at: null,
  }, env);
}

interface CredentialHost {
  /** Required current caller_app_access admin assertion; never a member-only helper. */
  assertAppAdmin(appId: string): Promise<void>;
  /** Verify trusted live deployment receipt and exact App revision, not a client assertion. */
  assertDeploymentReceipt(appId: string, revision: number, appRevision: string): Promise<void>;
  rpc: ServiceRpc;
  readCaller(environmentId: string, appId: string): Promise<CallerRow | null>;
  binding(appId: string): Promise<{ enabled: boolean; initialEnvironmentId: string | null }>;
  readSecretById(id: string): Promise<SecretRow | null>;
  /** Unique legacy lookup, including revocation and any available scope metadata. */
  readLegacySecret(appId: string, kind: string): Promise<SecretRow | null>;
}
function metadata(row: CallerRow): CredentialMetadata {
  return { appId: row.app_id, revision: row.credential_revision, deployedRevision: row.deployed_revision ?? null };
}
/** Internal library only. Task 2/8 must recheck human authorization in their eventual write transaction. */
export function makeCallerCredentials(environmentId: string, host: CredentialHost, env: NodeJS.ProcessEnv = process.env) {
  assertUuid(environmentId);
  function checked(row: unknown, appId: string): CallerRow {
    const value = (Array.isArray(row) ? row[0] : row) as CallerRow;
    if (!value || value.environment_id !== environmentId || value.app_id !== appId || value.credential_revision !== 1 || value.secret_kind !== callerCredentialKind(environmentId, appId)) throw Error('credential unavailable');
    assertUuid(value.id);
    if (value.username !== `app-${value.id}`) throw Error('credential unavailable');
    return value;
  }
  async function binding(appId: string) {
    try {
      const { enabled, initialEnvironmentId } = await host.binding(appId);
      if (typeof enabled !== 'boolean') throw Error();
      if (enabled || initialEnvironmentId !== null) assertUuid(initialEnvironmentId);
      return { enabled, initialEnvironmentId };
    } catch { throw Error('credential unavailable'); }
  }
  const rpc = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    try { return await host.rpc(name, args); } catch { throw Error('credential operation failed'); }
  };
  return {
    async ensure(appId: string, idempotencyKey: string): Promise<CredentialMetadata> {
      assertUuid(appId);
      if (!idempotencyKey || idempotencyKey.length > 200) throw Error('invalid idempotency key');
      await host.assertAppAdmin(appId);
      const { enabled, initialEnvironmentId } = await binding(appId);
      const value = sealedCallerCandidate(environmentId, appId, enabled ? initialEnvironmentId : null, env);
      // SQL writes once; randomized candidates on retries never replace persisted ciphertext.
      const row = await rpc(value.secretId ? 'app_api_ensure_caller_v2' : 'app_api_ensure_caller', {
        p_environment_id: environmentId, p_app_id: appId, p_idempotency_key: idempotencyKey,
        p_ciphertext: value.ciphertext,
        ...(value.secretId && { p_app_environment_id: value.appEnvironmentId, p_secret_id: value.secretId }),
      });
      return metadata(checked(row, appId));
    },
    async metadata(appId: string): Promise<CredentialMetadata | null> {
      assertUuid(appId); await host.assertAppAdmin(appId);
      try { const row = await host.readCaller(environmentId, appId); return row ? metadata(checked(row, appId)) : null; }
      catch { throw Error('credential unavailable'); }
    },
    /** Service-authenticated deployment/controller input; never a public response or log value. */
    async readEnv(identity: ServiceIdentity, appId: string): Promise<{ revision: number; env: Record<string, string> }> {
      assertServiceEnvironment(identity, environmentId); assertUuid(appId);
      try {
        const raw = await host.readCaller(environmentId, appId);
        if (!raw) return { revision: 0, env: {} };
        const row = checked(raw, appId);
        const { enabled, initialEnvironmentId } = await binding(appId);
        if (enabled && !row.secret_id) throw Error();
        if (row.secret_id != null) assertUuid(row.secret_id);
        const secret = row.secret_id
          ? await host.readSecretById(row.secret_id)
          : await host.readLegacySecret(appId, row.secret_kind);
        if (!secret || (row.secret_id != null && secret.id !== row.secret_id) ||
            secret.credential_revision !== row.credential_revision || secret.app_id !== appId ||
            secret.kind !== row.secret_kind || secret.revoked_at !== null ||
            secret.app_environment_id !== (row.app_environment_id ?? null) ||
            (enabled || row.app_environment_id != null) && row.app_environment_id !== initialEnvironmentId ||
            (!enabled && secret.encryption_version !== 1)) throw Error();
        const password = row.app_environment_id == null ? open(row.secret_kind, secret.ciphertext, env)
          : openScoped({ appId, appEnvironmentId: row.app_environment_id, kind: row.secret_kind }, secret, env);
        if (!password) throw Error();
        return { revision: row.credential_revision, env: { TEAMCLU_INTERNAL_API_USERNAME: row.username, TEAMCLU_INTERNAL_API_PASSWORD: password } };
      } catch { throw Error('credential unavailable'); }
    },
    async ackDeployment(appId: string, revision: number, appRevision: string): Promise<CredentialMetadata> {
      assertUuid(appId);
      if (revision !== 1 || typeof appRevision !== 'string' || !appRevision || appRevision.length > 200) throw Error('invalid deployment revision');
      await host.assertDeploymentReceipt(appId, revision, appRevision);
      await host.assertAppAdmin(appId);
      return metadata(checked(await rpc('app_api_ack_caller_deploy', { p_environment_id: environmentId, p_app_id: appId, p_revision: revision, p_app_revision: appRevision }), appId));
    },
  };
}

/** V2 never uses the legacy unscoped decryption path. */
export function scopedCallerCredentials(
  binding: import('./scoped-bindings.js').ScopedBinding, row: SecretRow, env: NodeJS.ProcessEnv,
) {
  assertUuid(binding.reservationId);
  assertUuid(binding.secretId);
  if (binding.role !== 'caller' || binding.revision !== 1 || row.id !== binding.secretId ||
      row.credential_revision !== binding.revision || row.encryption_version !== 2) throw Error('credential unavailable');
  const {appId,appEnvironmentId,gatewayEnvironmentId} = binding;
  assertUuid(appEnvironmentId);
  const password = openScoped({appId,appEnvironmentId,kind:callerCredentialKind(gatewayEnvironmentId,appId)},row,env);
  if (!/^[\w-]{43}$/.test(password)) throw Error('credential unavailable');
  return {username:binding.reservationId,password};
}

/** A verified V2 caller in APIG mode is a custom key, never HTTP Basic. */
export function apigCallerCredentials(
  binding: import('./scoped-bindings.js').ScopedBinding, row: SecretRow, env: NodeJS.ProcessEnv,
) {
  const { password: apiKey } = scopedCallerCredentials(binding, row, env);
  if (Buffer.from(apiKey, 'base64url').toString('base64url') !== apiKey || binding.keyId || binding.thumbprint)
    throw Error('credential unavailable');
  const fingerprint = createHash('sha256').update(apiKey).digest('hex');
  return { mode: 'apig', apiKey, version: binding.revision, fingerprint };
}
