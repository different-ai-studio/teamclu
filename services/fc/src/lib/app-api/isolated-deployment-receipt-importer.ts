import { createHash, type KeyObject } from 'node:crypto';
import postgres from 'postgres';
import { constantTimeEquals, open } from '../provisioning/app-secrets.js';
import { callerCredentialKind } from './caller-credentials.js';
import {
  createDeploymentReceiptHandoff, qaCallerCredentialSha256,
  type DeploymentReceiptHandoff, type DeploymentReceiptHandoffScope,
} from './deployment-receipt-handoff.js';
import { validatePublicKeyMetadata } from './public-keys.js';
import { assertQaTargetReadiness, type QaTargetReadinessProof } from './qa-deployment-receipt-probe.js';
import { assertUuid } from './runtime-types.js';

const ROLE = 'teamclu_stage_one_qa_receipts';

export interface IsolatedDeploymentReceiptScope extends DeploymentReceiptHandoffScope {
  callerOperationId: string;
  targetOperationId: string;
}

interface ImporterOptions {
  dsn: string | undefined;
  scope: IsolatedDeploymentReceiptScope;
  publicKey: KeyObject;
  /** The one-run Job key used to encrypt the freshly seeded caller password. */
  isolatedEncryptionKey: string;
  /** Private callback obtains the actual probe and fresh trusted service readback. */
  checkTargetReadiness?: (receipt: Readonly<DeploymentReceiptHandoff>) => Promise<{
    proof: QaTargetReadinessProof;
    currentReceipt: unknown;
  }>;
}

interface NativeReceipt {
  appId: string;
  operationId: string;
  attemptId: string;
  appRevision: string;
}

interface Enrollment {
  caller: null | { id: string; revision: number; username: string; secretKind: string; ciphertext: string };
  signingKey: null | { appId: string; teamId: string; keyId: string; revision: number; publicKeyPem: string };
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function parseIsolatedReceiptDatabaseUrl(dsn: string | undefined, environmentId: string) {
  assertUuid(environmentId);
  const database = 'teamclu_stage_one_qa_' + environmentId.replaceAll('-', '');
  const match = /^postgresql?:\/\/teamclu_stage_one_qa_receipts:([A-Za-z0-9._~-]{20,256})@127\.0\.0\.1:([1-9][0-9]{0,4})\/([a-z0-9_]+)$/.exec(dsn ?? '');
  if (!match || match[3] !== database || Number(match[2]) > 65535) throw Error('Invalid isolated receipt database configuration');
  return { database, password: match[1], port: Number(match[2]) };
}

/** Job-local entry point. There is no public handler or shared DB credential. */
export async function openIsolatedDeploymentReceiptImporter(options: ImporterOptions) {
  const { dsn, publicKey, isolatedEncryptionKey, checkTargetReadiness } = options;
  const scope = { ...options.scope, caller: { ...options.scope.caller }, target: { ...options.scope.target } };
  const { callerOperationId, targetOperationId, ...handoffScope } = scope;
  const { environmentId, runId, expiresAt, caller, target } = handoffScope;
  const handoff = createDeploymentReceiptHandoff(handoffScope);
  assertUuid(callerOperationId);
  assertUuid(targetOperationId);
  if (new Set([callerOperationId, targetOperationId, caller.attemptId, target.attemptId]).size !== 4 ||
      publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' ||
      !/^[A-Za-z0-9+/]{43}=$/.test(isolatedEncryptionKey) ||
      Buffer.from(isolatedEncryptionKey, 'base64').toString('base64') !== isolatedEncryptionKey) {
    throw Error('Invalid isolated receipt importer configuration');
  }
  const { database, password, port } = parseIsolatedReceiptDatabaseUrl(dsn, environmentId);
  const sql = postgres({
    host: '127.0.0.1', port, database, user: ROLE, password, ssl: false, target_session_attrs: 'read-write',
    fetch_types: false, prepare: false, debug: false, max: 1, connect_timeout: 3, onnotice: () => {},
    connection: { application_name: 'teamclu-stage-one-qa-receipts', statement_timeout: 5000, lock_timeout: 3000 },
  });
  try {
    const [seed] = await sql<{ ok: boolean }[]>`
      select exists (
        select from teamclu_stage_one_qa.run_scope s
        join teamclu_stage_one_qa.receipt_scope a on a.app_id = s.caller_app_id
        join teamclu_stage_one_qa.receipt_scope b on b.app_id = s.target_app_id
        join pg_catalog.pg_roles r on r.rolname = current_user
        where current_database() = ${database} and current_user = ${ROLE} and session_user = ${ROLE}
          and inet_server_addr() = '127.0.0.1'::inet
          and not (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls)
          and not has_database_privilege(current_user, current_database(), 'CREATE')
          and not has_schema_privilege(current_user, 'amux', 'USAGE')
          and not exists (select from pg_catalog.pg_auth_members m where m.member = r.oid)
          and r.rolvaliduntil = s.cutoff and s.cutoff = ${expiresAt}::timestamptz and s.cutoff > clock_timestamp()
          and s.environment_id = ${environmentId}::uuid and s.run_id = ${runId}::uuid
          and a.app_id = ${caller.appId}::uuid and a.attempt_id = ${caller.attemptId}::uuid
          and a.operation_id = ${callerOperationId}::uuid
          and b.app_id = ${target.appId}::uuid and b.attempt_id = ${target.attemptId}::uuid
          and b.operation_id = ${targetOperationId}::uuid
      ) as ok
    `;
    if (!seed?.ok || !handoff.isActive()) throw Error();
  } catch {
    await sql.end({ timeout: 1 }).catch(() => {});
    throw Error('Isolated receipt database scope unavailable');
  }

  function verify(envelope: unknown) {
    const receipt = handoff.verify(envelope, publicKey);
    if (receipt.operationId !== (receipt.appId === caller.appId ? callerOperationId : targetOperationId)) throw Error();
    Object.freeze(receipt.evidence);
    Object.freeze(receipt.caller);
    Object.freeze(receipt.signingKey);
    return Object.freeze(receipt);
  }

  async function rpc<T>(action: 'enrollment' | 'finalize' | 'readiness' | 'ack', receipt: DeploymentReceiptHandoff, binding?: object) {
    if (!handoff.isActive()) throw Error();
    const canonical = JSON.stringify(receipt);
    const [row] = await sql<{ value: T }[]>`select teamclu_stage_one_qa.receipt_rpc(
      ${action}, ${canonical}::text::jsonb, ${sha256(canonical)}, ${binding ? JSON.stringify(binding) : null}::text::jsonb
    ) as value`;
    if (row?.value == null || !handoff.isActive()) throw Error();
    return row.value;
  }

  async function readBinding(receipt: DeploymentReceiptHandoff) {
    const { caller: localCaller, signingKey: localKey } = await rpc<Enrollment>('enrollment', receipt);
    if (receipt.caller) {
      const kind = callerCredentialKind(environmentId, receipt.appId);
      if (localKey !== null || !localCaller || localCaller.id !== receipt.caller.id ||
          localCaller.revision !== 1 || localCaller.username !== `app-${receipt.caller.id}` || localCaller.secretKind !== kind ||
          typeof localCaller.ciphertext !== 'string' || localCaller.ciphertext.length > 1500) throw Error();
      const password = open(kind, localCaller.ciphertext, { APP_SECRETS_ENCRYPTION_KEY: isolatedEncryptionKey });
      if (!constantTimeEquals(receipt.caller.credentialSha256, qaCallerCredentialSha256(password))) throw Error();
      return { caller: { id: localCaller.id, revision: 1, ciphertextHash: sha256(localCaller.ciphertext) }, signingKey: null };
    }
    if (localCaller !== null || !localKey || !receipt.signingKey || localKey.appId !== receipt.appId ||
        localKey.teamId !== receipt.teamId || localKey.keyId !== receipt.signingKey.keyId ||
        typeof localKey.publicKeyPem !== 'string' || localKey.publicKeyPem.length > 4096) throw Error();
    const key = validatePublicKeyMetadata({ ...localKey, environmentId });
    if (!constantTimeEquals(key.thumbprint, receipt.signingKey.thumbprint)) throw Error();
    return { caller: null, signingKey: { keyId: key.keyId, revision: key.revision, pemHash: sha256(key.publicKeyPem), thumbprint: key.thumbprint } };
  }

  return {
    async importReceipt(envelope: unknown): Promise<NativeReceipt> {
      try {
        const receipt = verify(envelope);
        return await rpc('finalize', receipt, await readBinding(receipt));
      } catch {
        throw Error('Isolated deployment receipt rejected');
      }
    },
    async confirmTargetReadiness(envelope: unknown): Promise<NativeReceipt> {
      try {
        const receipt = verify(envelope);
        if (receipt.appId !== target.appId) throw Error();
        const { confirmed } = await rpc<{ confirmed: boolean }>('readiness', receipt);
        const { signingKey } = await readBinding(receipt);
        if (!signingKey) throw Error();
        if (!confirmed) {
          if (!checkTargetReadiness) throw Error();
          const { proof, currentReceipt } = await checkTargetReadiness(receipt);
          if (JSON.stringify(verify(currentReceipt)) !== JSON.stringify(receipt)) throw Error();
          assertQaTargetReadiness(proof, receipt);
        }
        return await rpc('ack', receipt, signingKey);
      } catch {
        throw Error('Isolated target readiness rejected');
      }
    },
    close: () => sql.end({ timeout: 3 }),
  };
}
