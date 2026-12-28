import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "./http-utils.js";
import { appSecretsUnavailable, initialEnvironmentId, readLegacyToken, readSecret, secretModeEnabled } from "./provisioning/environment-secrets.js";
import { readAppSecretsEncryptionKey, seal } from "./provisioning/app-secrets.js";

/**
 * Platform-signed app cron requests (issue #2072).
 *
 * A scheduled request carries no login session, so an app whose cron path is
 * public used to need its own shared secret: an env var, the same value pasted
 * into the job as an `Authorization` header, and a redeploy. Forgetting either
 * half left the job failing forever with a bare status code.
 *
 * Instead the platform keeps one signing key per app, injects it at deploy as
 * `TEAMCLU_CRON_SIGNING_KEY`, and signs every request the scheduler (and "run
 * now") sends. The app verifies with the same key; it never chooses, stores or
 * rotates it.
 *
 * The key is stable across deploys. A cron request
 * can land at any moment, including while a deploy is swapping the function:
 * rotating on every finalize would make every request during that window fail
 * against the function that still holds the old value.
 */

/** `amux.app_secrets.kind`; bound as AAD by seal(). */
export const APP_CRON_SIGNING_KEY_KIND = "cron_signing_key";

/** The env var the app reads. Under the reserved `TEAMCLU_` prefix. */
export const APP_CRON_SIGNING_KEY_ENV = "TEAMCLU_CRON_SIGNING_KEY";

export const CRON_JOB_HEADER = "x-teamclu-cron-job";
export const CRON_TIMESTAMP_HEADER = "x-teamclu-cron-timestamp";
export const CRON_NONCE_HEADER = "x-teamclu-cron-nonce";
export const CRON_SIGNATURE_HEADER = "x-teamclu-cron-signature";

/** How far the app should let the timestamp drift before refusing a request. */
export const CRON_SIGNATURE_MAX_SKEW_SECONDS = 300;

/** The headers the platform sets itself; a job's own header of the same name loses. */
export const CRON_SIGNED_HEADER_NAMES = new Set([
  CRON_JOB_HEADER,
  CRON_TIMESTAMP_HEADER,
  CRON_NONCE_HEADER,
  CRON_SIGNATURE_HEADER,
]);

export interface CronSignatureInput {
  key: string;
  jobId: string;
  /** Unix seconds. */
  timestamp: number;
  /**
   * Fresh per request. A valid signature alone can be replayed for the whole
   * skew window; the nonce is what lets an app refuse the second copy.
   */
  nonce: string;
  method: string;
  /** The path the request goes to, query string included, as sent. */
  path: string;
  body: string | null | undefined;
}

/**
 * `v1=hex(HMAC-SHA256(key, "v1\n" + timestamp + "\n" + nonce + "\n" + jobId + "\n" + METHOD + "\n" + path + "\n" + hex(sha256(body))))`.
 *
 * The job id is inside the MAC so a captured request cannot be replayed under a
 * different job's name; the nonce so an app can refuse the same request twice;
 * the body is hashed so a large one does not have to be buffered twice; the
 * version prefix is inside too, so a future scheme cannot be downgraded to this
 * one.
 */
export function cronSignature(input: CronSignatureInput): string {
  const bodyHash = createHash("sha256").update(input.body ?? "", "utf8").digest("hex");
  const payload = [
    "v1",
    String(input.timestamp),
    input.nonce,
    input.jobId,
    input.method.toUpperCase(),
    input.path,
    bodyHash,
  ].join("\n");
  return `v1=${createHmac("sha256", input.key).update(payload, "utf8").digest("hex")}`;
}

/** A fresh nonce for one request. */
export function newCronNonce(): string {
  return randomBytes(16).toString("hex");
}

export function signedCronHeaders(input: CronSignatureInput): Record<string, string> {
  return {
    [CRON_JOB_HEADER]: input.jobId,
    [CRON_TIMESTAMP_HEADER]: String(input.timestamp),
    [CRON_NONCE_HEADER]: input.nonce,
    [CRON_SIGNATURE_HEADER]: cronSignature(input),
  };
}

export type CronVerifyResult =
  | { ok: true; jobId: string; nonce: string }
  | { ok: false; reason: "missing" | "stale" | "mismatch" };

/**
 * The app side, as the platform defines it. The templates carry a copy of this
 * for apps to paste; this one is what the tests hold that copy to.
 *
 * It cannot see replays on its own: a verified result hands back the nonce, and
 * the app refuses one it has already seen within the skew window.
 */
export function verifyCronSignature(input: {
  key: string;
  method: string;
  path: string;
  body: string | null | undefined;
  headers: { get(name: string): string | null };
  now?: number;
}): CronVerifyResult {
  const jobId = input.headers.get(CRON_JOB_HEADER);
  const ts = input.headers.get(CRON_TIMESTAMP_HEADER);
  const nonce = input.headers.get(CRON_NONCE_HEADER);
  const sig = input.headers.get(CRON_SIGNATURE_HEADER);
  if (!input.key || !jobId || !ts || !nonce || !sig) return { ok: false, reason: "missing" };
  const timestamp = Number(ts);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > CRON_SIGNATURE_MAX_SKEW_SECONDS) {
    return { ok: false, reason: "stale" };
  }
  const expected = Buffer.from(
    cronSignature({ key: input.key, jobId, timestamp, nonce, method: input.method, path: input.path, body: input.body }),
  );
  const supplied = Buffer.from(sig);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, jobId, nonce };
}

/**
 * Compatibility mode only. The app's key, made on first use. Called from finalize so the function gets
 * it in its env; the scheduler only ever reads (see loadAppCronSigningKey).
 *
 * Race-safe on the first deploy: two overlapping finalizes may each generate a
 * key, but the insert never overwrites, and both return what the row holds —
 * so the function and the scheduler cannot end up with different keys.
 *
 * Returns undefined when the deployment has no APP_SECRETS_ENCRYPTION_KEY:
 * signing is an addition, and a deployment without app secrets must still be
 * able to deploy apps — its cron requests simply go out unsigned, as before.
 * Other failures throw; finalize catches them for the same reason.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function ensureAppCronSigningKey(admin: any, appId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (await secretModeEnabled(admin)) throw appSecretsUnavailable("legacy signing writer disabled");
  if (!readAppSecretsEncryptionKey(env)) return undefined;
  const existing = await readLegacyToken(admin, appId, APP_CRON_SIGNING_KEY_KIND, env);
  if (existing) return existing;
  const { error } = await admin.from("app_secrets").upsert(
    {
      app_id: appId,
      kind: APP_CRON_SIGNING_KEY_KIND,
      ciphertext: seal(APP_CRON_SIGNING_KEY_KIND, randomBytes(32).toString("base64url"), env),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "app_id,kind", ignoreDuplicates: true },
  );
  if (error) throw error;
  const stored = await readLegacyToken(admin, appId, APP_CRON_SIGNING_KEY_KIND, env);
  if (!stored) throw new Error("cron signing key was not stored");
  return stored;
}

/** Only compatibility mode permits an unsigned dispatch. Mode lookup itself
 * must succeed before the legacy fallback is reachable. */
export async function loadAppCronSigningKey(
  db: any, appId: string, env: NodeJS.ProcessEnv = process.env, entryEnvironmentId?: string | null, scoped = false,
): Promise<string | null> {
  if (await secretModeEnabled(db)) {
    const appEnvironmentId = scoped && entryEnvironmentId ? entryEnvironmentId : await initialEnvironmentId(db, appId);
    if (entryEnvironmentId !== undefined && appEnvironmentId !== entryEnvironmentId) {
      throw appSecretsUnavailable("cron environment mismatch");
    }
    const key = await readSecret(db, { appId, appEnvironmentId, kind: APP_CRON_SIGNING_KEY_KIND }, env);
    if (!key) throw appSecretsUnavailable("missing signing key");
    return key;
  }
  if (scoped) throw appSecretsUnavailable("scoped cron requires environment credentials");
  if (!readAppSecretsEncryptionKey(env)) return null;
  try {
    return await readLegacyToken(db, appId, APP_CRON_SIGNING_KEY_KIND, env);
  } catch (error) {
    if (error instanceof ApiError && error.code === "app_secrets_unavailable") throw error;
    console.warn("[app-cron] legacy signing key unreadable", { appId });
    return null;
  }
}
