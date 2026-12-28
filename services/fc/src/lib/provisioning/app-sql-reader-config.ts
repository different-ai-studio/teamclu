import { createHmac } from "node:crypto";

export interface AppSqlWorkbenchConfig {
  controlUrl: string;
  coordinationKey: string;
  passwords: Record<string, unknown>;
  readerKey?: Buffer;
}

export function appSqlWorkbenchConfig(env: NodeJS.ProcessEnv): AppSqlWorkbenchConfig | undefined {
  const controlUrl = env.APPS_SQL_WORKBENCH_CONTROL_URL?.trim();
  const coordinationKey = env.APPS_SQL_WORKBENCH_COORDINATION_KEY;
  if (env.APPS_SQL_WORKBENCH_LOGGING_VERIFIED !== "1" || !controlUrl || !coordinationKey) return undefined;
  try {
    const passwords: unknown = JSON.parse(env.APPS_SQL_WORKBENCH_ROLE_PASSWORDS ?? "{}");
    if (!passwords || typeof passwords !== "object" || Array.isArray(passwords)) return undefined;
    const encodedKey = env.APPS_SQL_WORKBENCH_READER_KEY;
    return {
      controlUrl,
      coordinationKey,
      passwords: passwords as Record<string, unknown>,
      readerKey: encodedKey && /^[a-f0-9]{64}$/i.test(encodedKey) ? Buffer.from(encodedKey, "hex") : undefined,
    };
  } catch {
    return undefined;
  }
}

type ReaderTarget = { orgId: string; appId: string; resources?: { readerRevision?: string; initial?: boolean; environmentId: string } };

export function automaticWorkbenchPassword(config: AppSqlWorkbenchConfig | undefined, target: ReaderTarget): string | undefined {
  if (target.resources?.readerRevision) {
    if (!config?.readerKey) return undefined;
    return createHmac("sha256", config.readerKey)
      .update(`teamclu/app-sql-reader/v3:${target.orgId}:${target.appId}:${target.resources.environmentId}:${target.resources.readerRevision}`)
      .digest("base64url");
  }
  if (target.resources?.initial === false) {
    if (!config?.readerKey) return undefined;
    return createHmac("sha256", config.readerKey)
      .update(`teamclu/app-sql-reader/v2:${target.orgId}:${target.appId}:${target.resources.environmentId}`)
      .digest("base64url");
  }
  // A pre-existing manual reader remains under the same operational ownership.
  if (!config?.readerKey || Object.hasOwn(config.passwords, target.appId)) return undefined;
  return createHmac("sha256", config.readerKey)
    .update(`teamclu/app-sql-reader/v1:${target.orgId}:${target.appId}`)
    .digest("base64url");
}

export function workbenchPassword(config: AppSqlWorkbenchConfig | undefined, target: ReaderTarget): string | undefined {
  if (target.resources?.readerRevision || target.resources?.initial === false) return automaticWorkbenchPassword(config, target);
  const password = config?.passwords[target.appId];
  return typeof password === "string" && password ? password : automaticWorkbenchPassword(config, target);
}
