import type { OperationFence } from "../app-environments/operations.js";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { ApiError } from "../http-utils.js";

type Env = NodeJS.ProcessEnv;

const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * 32-byte base64 AES-GCM key from env. Blank means app_secrets encrypt/decrypt
 * is unavailable until the operator configures it.
 */
export function readAppSecretsEncryptionKey(env: Env = process.env): string | undefined {
  const key = env.APP_SECRETS_ENCRYPTION_KEY?.trim();
  return key || undefined;
}

export function appSecretsUnavailable(reason?: string): ApiError {
  return new ApiError(
    503,
    "app_secrets_unavailable",
    reason ? `app secrets not configured: ${reason}` : "app secrets not configured",
  );
}

/** Decode and validate the deployment encryption key; 503 names the var when missing. */
export function requireAppSecretsEncryptionKey(env: Env = process.env): Buffer {
  const b64 = readAppSecretsEncryptionKey(env);
  if (!b64) throw appSecretsUnavailable("APP_SECRETS_ENCRYPTION_KEY is empty");
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) {
    throw appSecretsUnavailable("APP_SECRETS_ENCRYPTION_KEY must decode to 32 bytes");
  }
  return key;
}

/**
 * AES-256-GCM seal. Ciphertext is base64(iv || authTag || ciphertext); `kind`
 * is bound as AAD so a row cannot be replayed under another secret kind.
 */
export function seal(kind: string, plaintext: string, env: Env = process.env): string {
  const key = requireAppSecretsEncryptionKey(env);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(kind, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

/** Decrypt a seal() payload; throws when AAD/kind or integrity check fails. */
export function open(kind: string, ciphertext: string, env: Env = process.env): string {
  const key = requireAppSecretsEncryptionKey(env);
  const buf = Buffer.from(ciphertext, "base64");
  // `+ 1` here demanded at least one byte of payload, which made an EMPTY
  // plaintext unreadable: seal("") is a perfectly valid 28-byte message (iv +
  // tag + nothing), and open() rejected it as corrupt. The only caller that can
  // produce one is an env var deliberately set to the empty string, and the
  // symptom was that the variable vanished from every deploy while the panel
  // still listed it as set.
  if (buf.length < IV_LEN + TAG_LEN) {
    throw new ApiError(500, "app_secret_corrupt", "ciphertext is too short");
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const data = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAAD(Buffer.from(kind, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

const originKind = "app_api_origin_key";
export const OAUTH_CLIENT_SECRET_KIND = "oauth_client_secret";

export type SecretScope = { appId: string; appEnvironmentId: string | null; kind: string };
export type SecretRow = {
  id: string;
  app_id: string;
  app_environment_id: string | null;
  kind: string;
  ciphertext: string;
  encryption_version: number;
  credential_revision: number;
  revoked_at: string | null;
};

// Supabase service-role client, matching the existing provisioning adapters.
type Admin = { from(table: string): any; rpc?: (name: string, args: any) => PromiseLike<{ data: any; error: any }> };
const columns = "id,app_id,app_environment_id,kind,ciphertext,encryption_version,credential_revision,revoked_at";

export function applicationKind(kind: string): boolean {
  return kind === OAUTH_CLIENT_SECRET_KIND || kind === "git_https_credential";
}

function aad(scope: SecretScope, id: string): string {
  return JSON.stringify(["teamclu.app_secrets", 2, scope.appId, scope.appEnvironmentId, scope.kind, id]);
}

function validateScope({ appId, appEnvironmentId, kind }: SecretScope) {
  if (!appId || !kind || (applicationKind(kind) ? appEnvironmentId !== null : !appEnvironmentId)) {
    throw appSecretsUnavailable("invalid scope");
  }
}

export function sealV2(scope: SecretScope, id: string, plaintext: string, env?: Env): string {
  validateScope(scope);
  if (!id) throw appSecretsUnavailable("missing secret ID");
  return seal(aad(scope, id), plaintext, env);
}

/** V1 authenticates kind only. The repository must verify its immutable A1 binding. */
export function openScoped(scope: SecretScope, row: SecretRow, env?: Env): string {
  validateScope(scope);
  if (!row.id || row.app_id !== scope.appId || row.app_environment_id !== scope.appEnvironmentId ||
      row.kind !== scope.kind || row.revoked_at !== null ||
      !Number.isSafeInteger(row.credential_revision) || row.credential_revision < 1) {
    throw appSecretsUnavailable("invalid secret binding");
  }
  switch (row.encryption_version) {
    case 1: return open(scope.kind, row.ciphertext, env);
    case 2: return open(aad(scope, row.id), row.ciphertext, env);
    default: throw appSecretsUnavailable("unknown encryption version");
  }
}

export async function secretModeEnabled(admin: Admin): Promise<boolean> {
  const { data, error } = await admin.from("app_secret_mode").select("enabled").eq("singleton", true).maybeSingle();
  if (error || typeof data?.enabled !== "boolean") throw appSecretsUnavailable("missing secret mode");
  return data.enabled;
}

export async function initialEnvironmentId(admin: Admin, appId: string): Promise<string> {
  const { data, error } = await admin.from("app_environment_migrations")
    .select("initial_environment_id").eq("app_id", appId).maybeSingle();
  if (error || !data?.initial_environment_id) throw appSecretsUnavailable("missing initial environment");
  return data.initial_environment_id;
}

async function lookup(admin: Admin, scope: SecretScope): Promise<SecretRow | null> {
  const { appId, appEnvironmentId, kind } = scope;
  let query = admin.from("app_secrets").select(columns).eq("app_id", appId).eq("kind", kind);
  query = appEnvironmentId === null
    ? query.is("app_environment_id", null)
    : query.eq("app_environment_id", appEnvironmentId);
  const { data, error } = await query.maybeSingle();
  if (error || data === undefined) throw appSecretsUnavailable("secret lookup failed");
  return data;
}

async function scopedRow(admin: Admin, scope: SecretScope, enabled: boolean) {
  validateScope(scope);
  const { appId, appEnvironmentId } = scope;
  if (appEnvironmentId !== null) {
    const { data, error } = await admin.from("app_environments")
      .select("id").eq("app_id", appId).eq("id", appEnvironmentId).maybeSingle();
    if (error || data?.id !== appEnvironmentId) throw appSecretsUnavailable("environment mismatch");
  }
  const row = await lookup(admin, scope);
  if ((!enabled || row?.encryption_version === 1) && appEnvironmentId !== null &&
      await initialEnvironmentId(admin, appId) !== appEnvironmentId) {
    throw appSecretsUnavailable("wrong initial environment");
  }
  return row;
}

async function readInMode(admin: Admin, scope: SecretScope, enabled: boolean, env?: Env): Promise<string | null> {
  const row = await scopedRow(admin, scope, enabled);
  return row === null ? null : openScoped(scope, row, env);
}

// Read-only. Authenticate and identify the very same row, including the V1
// initial-environment restriction. Never allocate a secret during rollback.
export async function readEvidenceCredential(admin: Admin, scope: SecretScope, env?: Env) {
  if (scope.kind === originKind) throw appSecretsUnavailable();
  if (!scope.appEnvironmentId || !await secretModeEnabled(admin)) throw appSecretsUnavailable();
  const row = await scopedRow(admin, scope, true);
  if (!row) throw appSecretsUnavailable();
  const value = openScoped(scope, row, env);
  if (!value) throw appSecretsUnavailable();
  return { value, ref: { kind: row.kind, secretId: row.id, credentialRevision: row.credential_revision,
    gatewayEnvironmentId: null, revoked: false } };
}

// Service-side B1 deploys only. The RPC checks the full operation, actor,
// binding revision, claim state and V1 initial mapping in the same transaction.
async function deploySecret(admin: Admin, scope: SecretScope, fence: OperationFence, generate?: () => string) {
  if (!admin.rpc || scope.appId !== fence.appId || scope.appEnvironmentId !== fence.environmentId) {
    throw appSecretsUnavailable("invalid deploy scope");
  }
  const candidate = generate ? newSecret(scope, generate(), true) : null;
  const { data, error } = await admin.rpc("environment_runtime_secret", {
    p_fence: fence, p_kind: scope.kind,
    p_candidate: candidate && { id: candidate.id, ciphertext: candidate.ciphertext },
  });
  if (error || data === undefined || (data === null && candidate)) throw appSecretsUnavailable("runtime secret unavailable");
  if (data === null) return null;
  if (data.credential_revision !== 1) throw appSecretsUnavailable("invalid credential revision");
  return openScoped(scope, data);
}

export async function readSecret(admin: Admin, scope: SecretScope, env?: Env, fence?: OperationFence): Promise<string | null> {
  if (scope.kind === originKind) throw appSecretsUnavailable();
  if (fence) return deploySecret(admin, scope, fence);
  return readInMode(admin, scope, await secretModeEnabled(admin), env);
}

function newSecret(scope: SecretScope, plaintext: string, enabled: boolean): SecretRow {
  const id = randomUUID();
  return {
    id, app_id: scope.appId, app_environment_id: scope.appEnvironmentId, kind: scope.kind,
    ciphertext: enabled ? sealV2(scope, id, plaintext) : seal(scope.kind, plaintext),
    encryption_version: enabled ? 2 : 1, credential_revision: 1, revoked_at: null,
  };
}

export async function ensureSecret(admin: Admin, scope: SecretScope, generate: () => string, fence?: OperationFence): Promise<string> {
  if (scope.kind === originKind) throw appSecretsUnavailable();
  if (fence) {
    const value = await deploySecret(admin, scope, fence, generate);
    if (!value) throw appSecretsUnavailable("empty runtime secret");
    return value;
  }
  const enabled = await secretModeEnabled(admin);
  const existing = await readInMode(admin, scope, enabled);
  if (existing !== null) return existing;
  const plaintext = generate();
  const { error } = await admin.from("app_secrets").insert(newSecret(scope, plaintext, enabled));
  if (!error) return plaintext;
  if (error.code === "23505") {
    const winner = await readSecret(admin, scope);
    if (winner !== null) return winner;
  }
  // SQL details may include the failing row.
  throw appSecretsUnavailable("secret insert failed");
}

/** An explicit user replacement, never used by release-time ensure. */
export async function replaceApplicationSecret(admin: Admin, appId: string, kind: string, plaintext: string) {
  const scope = { appId, appEnvironmentId: null, kind };
  validateScope(scope);
  const row = await lookup(admin, scope);
  if (!row) {
    const { error } = await admin.from("app_secrets").insert(newSecret(scope, plaintext, true));
    if (error) throw appSecretsUnavailable("secret insert failed");
    return;
  }
  openScoped(scope, row);
  const { data, error } = await admin.from("app_secrets").update({
    ciphertext: sealV2(scope, row.id, plaintext), encryption_version: 2,
    credential_revision: row.credential_revision + 1, updated_at: new Date().toISOString(),
  }).eq("app_id", appId).eq("kind", kind).is("app_environment_id", null)
    .eq("id", row.id).eq("credential_revision", row.credential_revision)
    .is("revoked_at", null).select("id").maybeSingle();
  if (error || data?.id !== row.id) throw appSecretsUnavailable("secret replacement failed");
}

/** Before A1 backfill a token can still be unbound under the legacy unique key. */
export async function readLegacyToken(admin: Admin, appId: string, kind: string, env?: Env): Promise<string | null> {
  const { data, error } = await admin.from("app_secrets").select(columns)
    .eq("app_id", appId).eq("kind", kind).maybeSingle();
  if (error) throw appSecretsUnavailable("token lookup failed");
  if (data === null) return null;
  if (data?.encryption_version !== 1 || data.revoked_at !== null || data.app_id !== appId || data.kind !== kind) {
    throw appSecretsUnavailable("invalid legacy token");
  }
  if (data.app_environment_id !== null && data.app_environment_id !== await initialEnvironmentId(admin, appId)) {
    throw appSecretsUnavailable("wrong initial environment");
  }
  return open(kind, data.ciphertext, env);
}

type OriginScope = { appId: string; appEnvironmentId: string };

/** Generate independently of caller credentials. Only the database chooses the
 * winner under the provider environment lock, together with draft registration. */
export function originCandidate(scope: OriginScope, env?: Env, id: string = randomUUID()) {
  const value = randomBytes(32).toString("base64url");
  return { id, ciphertext: sealV2({ ...scope, kind: originKind }, id, value, env) };
}

export function openOriginKey(scope: OriginScope, row: SecretRow, env?: Env) {
  try {
    if (row.encryption_version !== 2) throw Error();
    const value = openScoped({ ...scope, kind: originKind }, row, env);
    if (value.length !== 43 || Buffer.from(value, "base64url").toString("base64url") !== value) throw Error();
    return value;
  } catch {
    throw appSecretsUnavailable();
  }
}

/** Service-role only. The authenticated actor and CAS are checked again inside
 * reset. A retry after a lost reply must carry the original expectedRevision. */
export async function resetOriginKey(
  admin: { rpc: NonNullable<Admin["rpc"]> },
  input: OriginScope & { userId: string; expectedRevision: number },
  env?: Env,
) {
  const { appId, appEnvironmentId, userId, expectedRevision } = input;
  if (!userId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new ApiError(422, "validation_failed", "Invalid origin reset");
  }
  async function request(id?: string) {
    try {
      const { data, error } = await admin.rpc("app_api_origin_secret", {
        p_app_id: appId, p_app_environment_id: appEnvironmentId,
        p_action: id ? "reset" : "read", p_user_id: id ? userId : null,
        p_candidate: id ? originCandidate({ appId, appEnvironmentId }, env, id) : null,
        p_expected_revision: id ? expectedRevision : null,
      });
      if (error) throw error;
      if (!data?.id || data.app_id !== appId || data.app_environment_id !== appEnvironmentId ||
          data.kind !== originKind || data.revoked_at !== null || data.encryption_version !== 2 ||
          !Number.isSafeInteger(data.credential_revision) || data.credential_revision < 1 ||
          (id && (data.id !== id || data.credential_revision !== expectedRevision + 1))) throw Error();
      return data as SecretRow;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "PT403") throw new ApiError(403, "forbidden", "Environment administrator required");
      if (code === "PT409") throw new ApiError(409, "conflict", "Refresh the origin revision");
      throw appSecretsUnavailable();
    }
  }
  const current = await request();
  const next = await request(current.id);
  return { revision: next.credential_revision };
}
