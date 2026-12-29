import { timingSafeEqual } from "node:crypto";
import {
  applicationKind, appSecretsUnavailable, readSecret,
  replaceApplicationSecret, seal, secretModeEnabled, readLegacyToken,
} from "./environment-secrets.js";

export {
  appSecretsUnavailable, open, readAppSecretsEncryptionKey, requireAppSecretsEncryptionKey, seal,
  OAUTH_CLIENT_SECRET_KIND,
} from "./environment-secrets.js";

/**
 * Kind for the token a deployed app presents to mint its own storage
 * credentials. A2 keeps this token stable across releases. Each successful
 * exchange still mints short-lived STS credentials.
 */
export const APP_STORAGE_TOKEN_KIND = "storage_token";

/**
 * Kind for the token a deployed app presents to post a server action into its
 * main session (docs/specs/2026-11-29-app-agent-session-design.md §11). Its
 * own kind, not the storage token: a leak of one must not carry the other's
 * power. A2 preserves it across releases independently of file storage.
 */
export const APP_ACTION_TOKEN_KIND = "action_token";

/**
 * Compare a presented app token with the sealed one in constant time. No
 * short-circuiting: both branches do the same work and the comparison always
 * runs over equal-length buffers.
 */
export function constantTimeEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(actual ?? ""), "utf8");
  const padded = Buffer.alloc(a.length);
  b.copy(padded, 0, 0, Math.min(a.length, b.length));
  return timingSafeEqual(a, padded) && a.length === b.length;
}

function runtimeToken(kind: string) {
  return kind === APP_STORAGE_TOKEN_KIND || kind === APP_ACTION_TOKEN_KIND;
}

export async function putAppSecretSupabase(admin: any, appId: string, kind: string, plaintext: string): Promise<void> {
  if (await secretModeEnabled(admin)) {
    return replaceApplicationSecret(admin, appId, kind, plaintext);
  }
  if (!applicationKind(kind) && !runtimeToken(kind)) throw appSecretsUnavailable("unsupported legacy kind");
  // The compatibility trigger binds runtime tokens and guards revoked rows.
  const { error } = await admin.from("app_secrets").upsert(
    { app_id: appId, kind, ciphertext: seal(kind, plaintext), updated_at: new Date().toISOString() },
    { onConflict: "app_id,kind" },
  );
  if (error) throw appSecretsUnavailable("legacy write failed");
}

export async function getAppSecretSupabase(admin: any, appId: string, kind: string): Promise<string | null> {
  if (applicationKind(kind)) return readSecret(admin, { appId, kind, appEnvironmentId: null });
  return (await readRuntimeToken(admin, appId, kind)).value;
}

export async function readRuntimeToken(admin: any, appId: string, kind: string, appEnvironmentId?: string) {
  if (!runtimeToken(kind)) throw appSecretsUnavailable("unsupported token");
  if (!await secretModeEnabled(admin)) {
    if (appEnvironmentId !== undefined) return { environmentId: null, value: null };
    return { environmentId: null, value: await readLegacyToken(admin, appId, kind) };
  }
  const mapping = await admin.from("app_environment_migrations").select("initial_environment_id")
    .eq("app_id", appId).eq("phase", "active").maybeSingle();
  if (mapping.error) throw appSecretsUnavailable("binding lookup failed");
  if (!mapping.data?.initial_environment_id) return { environmentId: null, value: null };
  const environmentId = appEnvironmentId === undefined ? mapping.data.initial_environment_id : appEnvironmentId;
  if (!environmentId) return { environmentId: null, value: null };
  const active = await admin.from("app_environments").select("id")
    .eq("app_id", appId).eq("id", environmentId).eq("lifecycle", "active").maybeSingle();
  if (active.error) throw appSecretsUnavailable("environment lookup failed");
  if (active.data?.id !== environmentId) return { environmentId, value: null };
  return { environmentId, value: await readSecret(admin, { appId, kind, appEnvironmentId: environmentId }) };
}

/** app-token routes run on a service-role repository. Never accept a scope
 * from the request. STS must also verify this identity against its storage pin. */
export async function authenticateRuntimeToken(admin: any, appId: string, kind: string, token: string, appEnvironmentId?: string) {
  if (!token) return null;
  const { environmentId, value } = await readRuntimeToken(admin, appId, kind, appEnvironmentId);
  return value && constantTimeEquals(value, token) ? { environmentId } : null;
}

export async function deleteAppSecretSupabase(admin: any, appId: string, kind: string): Promise<void> {
  if (!applicationKind(kind)) throw appSecretsUnavailable("unsupported deletion");
  await secretModeEnabled(admin);
  const { error } = await admin.from("app_secrets").delete()
    .eq("app_id", appId).eq("kind", kind).is("app_environment_id", null);
  if (error) throw appSecretsUnavailable("secret deletion failed");
}
