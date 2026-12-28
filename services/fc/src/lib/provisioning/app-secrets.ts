import { timingSafeEqual } from "node:crypto";
import {
  applicationKind, appSecretsUnavailable, initialEnvironmentId, readSecret,
  replaceApplicationSecret, seal, secretModeEnabled, readLegacyToken,
} from "./environment-secrets.js";

export {
  appSecretsUnavailable, open, readAppSecretsEncryptionKey, requireAppSecretsEncryptionKey, seal,
  OAUTH_CLIENT_SECRET_KIND,
} from "./environment-secrets.js";

/**
 * Kind for the token a deployed app presents to mint its own storage
 * credentials. Regenerated on every finalize and written into the function env
 * in the same breath, exactly like the app's Postgres password: a token that is
 * sealed here but never injected is a credential the app has no way to use.
 */
export const APP_STORAGE_TOKEN_KIND = "storage_token";

/**
 * Kind for the token a deployed app presents to post a server action into its
 * main session (docs/specs/2026-11-29-app-agent-session-design.md §11). Its
 * own kind, not the storage token: a leak of one must not carry the other's
 * power. Regenerated on every finalize, with no grace for the previous one.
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
  if (!runtimeToken(kind)) throw appSecretsUnavailable("unsupported token");
  if (!await secretModeEnabled(admin)) return readLegacyToken(admin, appId, kind);
  return readSecret(admin, { appId, kind, appEnvironmentId: await initialEnvironmentId(admin, appId) });
}

export async function deleteAppSecretSupabase(admin: any, appId: string, kind: string): Promise<void> {
  if (!applicationKind(kind)) throw appSecretsUnavailable("unsupported deletion");
  await secretModeEnabled(admin);
  const { error } = await admin.from("app_secrets").delete()
    .eq("app_id", appId).eq("kind", kind).is("app_environment_id", null);
  if (error) throw appSecretsUnavailable("secret deletion failed");
}
