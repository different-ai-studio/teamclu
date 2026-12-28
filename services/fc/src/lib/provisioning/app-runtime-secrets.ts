import type { OperationFence } from "../app-environments/operations.js";
import type { readStageOneDeploymentEnrollment } from "../app-api/deploy-receipt.js";
import { randomBytes } from "node:crypto";
import { APP_CRON_SIGNING_KEY_ENV, APP_CRON_SIGNING_KEY_KIND } from "../app-cron-signing.js";
import { ApiError } from "../http-utils.js";
import { appConnectionString, readAppsAdminUrl, readAppsAppUrl, resolveAppConnectionString, withDatabaseName } from "./app-postgres.js";
import type { BoundRuntime } from "./app-database-secret.js";
import { APP_ACTION_TOKEN_KIND, APP_STORAGE_TOKEN_KIND, constantTimeEquals } from "./app-secrets.js";
import { ensureSecret, initialEnvironmentId, readSecret, secretModeEnabled } from "./environment-secrets.js";

type Enrollment = Awaited<ReturnType<typeof readStageOneDeploymentEnrollment>>;
type Context = {
  fence?: OperationFence;
  admin: Parameters<typeof readSecret>[0];
  appId: string;
  appEnvironmentId: string;
  runtime: BoundRuntime;
  database?: { database: string; schema: string; role: string; password: string; env: NodeJS.ProcessEnv };
  storage: boolean;
  action: boolean;
  caller?: NonNullable<Enrollment>["caller"];
  readEnrollment?(): Promise<Enrollment>;
  checkFence(): Promise<void>;
};

function unavailable(): never {
  throw new ApiError(409, "app_runtime_identity_unverified", "Cannot verify the current App runtime credentials.");
}

/** Only after readBoundRuntime. A serving function is evidence for comparison,
 * never a source from which to recreate a missing or revoked secret. */
export async function resolveRuntimeSecrets(ctx: Context) {
  const { admin, appId, appEnvironmentId, runtime } = ctx;
  const capabilities = [
    ["TEAMCLU_STORAGE_TOKEN", APP_STORAGE_TOKEN_KIND, ctx.storage],
    ["TEAMCLU_ACTION_TOKEN", APP_ACTION_TOKEN_KIND, ctx.action],
    [APP_CRON_SIGNING_KEY_ENV, APP_CRON_SIGNING_KEY_KIND, true],
  ] as const;
  const values: Record<string, string> = {};
  async function checkTarget() {
    await ctx.checkFence();
    if (ctx.fence) {
      if (ctx.caller || ctx.fence.appId !== appId || ctx.fence.environmentId !== appEnvironmentId) unavailable();
    } else if (!await secretModeEnabled(admin) || await initialEnvironmentId(admin, appId) !== appEnvironmentId) unavailable();
  }
  await checkTarget();
  // Validate all serving identities before allocating even one new credential.
  for (const [name, kind, enabled] of capabilities) {
    const serving = runtime?.[name];
    if (!enabled && serving === undefined) continue;
    if (!enabled) unavailable();
    const stored = await readSecret(admin, { appId, appEnvironmentId, kind }, undefined, ctx.fence);
    if (stored === "" || (serving !== undefined && (!stored || !constantTimeEquals(stored, serving)))) unavailable();
    if (stored !== null) values[name] = stored;
  }
  for (const [name, kind, enabled] of capabilities) {
    if (!enabled || values[name]) continue;
    await ctx.checkFence();
    const value = await ensureSecret(admin, { appId, appEnvironmentId, kind }, () => randomBytes(32).toString("base64url"), ctx.fence);
    if (!value) unavailable();
    values[name] = value;
  }
  // Migrations and log provisioning can take time. Re-read before the FC write,
  // and reject any override in the fully composed environment.
  async function verify(env: Record<string, string>) {
    await checkTarget();
    if (ctx.fence && env.TEAMCLU_APP_ENVIRONMENT_ID !== appEnvironmentId) unavailable();
    for (const [name, kind, enabled] of capabilities) {
      if (env[name] !== values[name]) unavailable();
      if (enabled && !constantTimeEquals(values[name], await readSecret(admin, { appId, appEnvironmentId, kind }, undefined, ctx.fence) ?? "")) unavailable();
    }
    if (ctx.database) {
      const { database, schema, role, password, env: profile } = ctx.database;
      const saved = await readSecret(admin, { appId, appEnvironmentId, kind: "database_password" }, undefined, ctx.fence);
      const adminUrl = readAppsAdminUrl(profile);
      if (!adminUrl || !saved || !constantTimeEquals(password, saved)) unavailable();
      const connection = appConnectionString(withDatabaseName(adminUrl, database), role, schema, saved);
      const expected = resolveAppConnectionString(connection, adminUrl, readAppsAppUrl(profile), profile);
      if (!constantTimeEquals(expected, env.DATABASE_URL)) unavailable();
    }
    // The enrollment RPC rechecks the grant and the scoped secret, including
    // revocation. Never inject an unplanned or stale Caller after migrations.
    if (ctx.caller) {
      const current = await ctx.readEnrollment?.();
      const caller = current?.caller;
      if (!current || !caller || caller.id !== ctx.caller.id || caller.revision !== ctx.caller.revision ||
          caller.secretId !== ctx.caller.secretId || caller.ciphertextHash !== ctx.caller.ciphertextHash ||
          (caller.appEnvironmentId !== undefined && caller.appEnvironmentId !== appEnvironmentId) ||
          env.TEAMCLU_INTERNAL_API_USERNAME !== current.env.TEAMCLU_INTERNAL_API_USERNAME ||
          !constantTimeEquals(current.env.TEAMCLU_INTERNAL_API_PASSWORD, env.TEAMCLU_INTERNAL_API_PASSWORD)) unavailable();
    } else if (env.TEAMCLU_INTERNAL_API_USERNAME !== undefined || env.TEAMCLU_INTERNAL_API_PASSWORD !== undefined) {
      unavailable();
    }
    await ctx.checkFence();
  }
  return { values, verify };
}
