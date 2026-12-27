import { spawnSync } from "node:child_process";
import { infraEnv, orgInfraProfile } from "../app-platform/infra.js";
import type { CopyGit } from "./contract.js";
import { createServiceRoleClient } from "../supabase.js";
import * as db from "./postgres-snapshot.js";
import { runAppCopyTick } from "./runner.js";
import { CopyStore } from "./store.js";

export type AppCopyTick = (deadline: number) => Promise<void>;

export function createAppCopyRuntime(env: NodeJS.ProcessEnv, provider?: {
  git: CopyGit;
  onPublished?(admin: ReturnType<typeof createServiceRoleClient>, appId: string, signal: AbortSignal): Promise<unknown>;
}): {
  appCopyAvailable: () => boolean;
  appCopyTick?: AppCopyTick;
} {
  if (!env.APP_CRON_SECRET?.trim() || !env.SUPABASE_URL?.trim() || !env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    return { appCopyAvailable: () => false };
  }
  const enabled = !!provider && spawnSync("git", ["--version"], {stdio:"ignore", timeout:1500}).status === 0;
  const appCopyTick: AppCopyTick = async deadline => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const tickSignal = AbortSignal.timeout(remaining);
    const admin = createServiceRoleClient((input, init) => fetch(input, {
      ...init, signal: AbortSignal.any([tickSignal, AbortSignal.timeout(4_000), ...(init?.signal ? [init.signal] : [])]),
    }));
    const store = new CopyStore(admin as unknown as ConstructorParameters<typeof CopyStore>[0], env);
    // Expired artifacts must be purged even while the forge reader is disabled.
    await store.sweepExpiredSnapshots().catch(() => {
      console.warn("Expired app copy snapshot sweep unavailable.");
    });
    if (!enabled || !provider) return;
    const {git, onPublished} = provider;
    await runAppCopyTick({
      store, git, db,
      targetProfile: org => orgInfraProfile(org, env),
      databaseEnv: profile => infraEnv(profile, env),
      adminUrl: profile => infraEnv(profile, env).APPS_DB_ADMIN_URL?.trim(),
      onPublished: onPublished ? (appId, signal) => onPublished(admin, appId, signal) : undefined,
    }, deadline);
  };
  return {appCopyAvailable: () => enabled, appCopyTick};
}
