import { randomBytes } from "node:crypto";
import { APP_CRON_SIGNING_KEY_ENV, APP_CRON_SIGNING_KEY_KIND } from "../app-cron-signing.js";
import { ApiError } from "../http-utils.js";
import { appConnectionString, readAppsAdminUrl, readAppsAppUrl, resolveAppConnectionString, withDatabaseName } from "./app-postgres.js";
import type { BoundRuntime } from "./app-database-secret.js";
import { APP_ACTION_TOKEN_KIND, APP_STORAGE_TOKEN_KIND, constantTimeEquals } from "./app-secrets.js";
import { ensureSecret, initialEnvironmentId, readSecret, secretModeEnabled } from "./environment-secrets.js";

type Context = {
  admin: Parameters<typeof readSecret>[0];
  appId: string;
  appEnvironmentId: string;
  runtime: BoundRuntime;
  database?: { database: string; schema: string; role: string; password: string; env: NodeJS.ProcessEnv };
  storage: boolean;
  action: boolean;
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
    if (!await secretModeEnabled(admin) || await initialEnvironmentId(admin, appId) !== appEnvironmentId) unavailable();
  }
  await checkTarget();
  // Validate all serving identities before allocating even one new credential.
  for (const [name, kind, enabled] of capabilities) {
    const serving = runtime?.[name];
    if (!enabled && serving === undefined) continue;
    if (!enabled) unavailable();
    const stored = await readSecret(admin, { appId, appEnvironmentId, kind });
    if (stored === "" || (serving !== undefined && (!stored || !constantTimeEquals(stored, serving)))) unavailable();
    if (stored !== null) values[name] = stored;
  }
  for (const [name, kind, enabled] of capabilities) {
    if (!enabled || values[name]) continue;
    await ctx.checkFence();
    const value = await ensureSecret(admin, { appId, appEnvironmentId, kind }, () => randomBytes(32).toString("base64url"));
    if (!value) unavailable();
    values[name] = value;
  }
  // Migrations and log provisioning can take time. Re-read before the FC write,
  // and reject any override in the fully composed environment.
  async function verify(env: Record<string, string>) {
    await checkTarget();
    for (const [name, kind, enabled] of capabilities) {
      if (env[name] !== values[name]) unavailable();
      if (enabled && !constantTimeEquals(values[name], await readSecret(admin, { appId, appEnvironmentId, kind }) ?? "")) unavailable();
    }
    if (ctx.database) {
      const { database, schema, role, password, env: profile } = ctx.database;
      const saved = await readSecret(admin, { appId, appEnvironmentId, kind: "database_password" });
      const adminUrl = readAppsAdminUrl(profile);
      if (!adminUrl || !saved || !constantTimeEquals(password, saved)) unavailable();
      const connection = appConnectionString(withDatabaseName(adminUrl, database), role, schema, saved);
      const expected = resolveAppConnectionString(connection, adminUrl, readAppsAppUrl(profile), profile);
      if (!constantTimeEquals(expected, env.DATABASE_URL)) unavailable();
    }
    await ctx.checkFence();
  }
  return { values, verify };
}
