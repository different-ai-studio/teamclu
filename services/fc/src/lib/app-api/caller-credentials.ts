import { randomBytes } from 'node:crypto';
import { seal, open } from '../provisioning/app-secrets.js';
import { assertUuid, assertServiceEnvironment, type CallerRow, type CredentialMetadata, type ServiceIdentity, type ServiceRpc } from './runtime-types.js';
export function callerCredentialKind(environmentId: string, appId: string): string {
  assertUuid(environmentId); assertUuid(appId);
  return `app_api_caller:${environmentId}:${appId}:v1`;
}
export function sealedCallerCandidate(environmentId: string, appId: string, env: NodeJS.ProcessEnv = process.env) {
  return seal(callerCredentialKind(environmentId, appId), randomBytes(32).toString('base64url'), env);
}
interface CredentialHost {
  /** Required current caller_app_access admin assertion; never a member-only helper. */
  assertAppAdmin(appId: string): Promise<void>;
  /** Verify trusted live deployment receipt and exact App revision, not a client assertion. */
  assertDeploymentReceipt(appId: string, revision: number, appRevision: string): Promise<void>;
  rpc: ServiceRpc;
  readCaller(environmentId: string, appId: string): Promise<CallerRow | null>;
  readCiphertext(appId: string, kind: string): Promise<string | null>;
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
  const rpc = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    try { return await host.rpc(name, args); } catch { throw Error('credential operation failed'); }
  };
  return {
    async ensure(appId: string, idempotencyKey: string): Promise<CredentialMetadata> {
      assertUuid(appId);
      if (!idempotencyKey || idempotencyKey.length > 200) throw Error('invalid idempotency key');
      await host.assertAppAdmin(appId);
      const candidate = sealedCallerCandidate(environmentId, appId, env);
      // SQL writes once; randomized candidates on retries never replace persisted ciphertext.
      const row = await rpc('app_api_ensure_caller', { p_environment_id: environmentId, p_app_id: appId, p_idempotency_key: idempotencyKey, p_ciphertext: candidate });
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
        const ciphertext = await host.readCiphertext(appId, row.secret_kind);
        if (!ciphertext) throw Error();
        const password = open(row.secret_kind, ciphertext, env);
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
