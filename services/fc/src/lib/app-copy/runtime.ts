import { spawnSync } from "node:child_process";
import { infraEnv, orgInfraProfile } from "../app-platform/infra.js";
import { makeGitCopyForge } from "../forge/gitea/app-copy.js";
import { makeGiteaClient, readGiteaConfig } from "../forge/gitea/client.js";
import { giteaAccountAuthEnabled } from "../forge/gitea/sync-runner.js";
import { syncAppToGitea } from "../forge/gitea/sync.js";
import { createServiceRoleClient } from "../supabase.js";
import * as db from "./postgres-snapshot.js";
import { runAppCopyTick } from "./runner.js";
import { CopyStore } from "./store.js";

export type AppCopyTick = (deadline: number) => Promise<void>;

export function appCopyRuntimeFromEnv(env = process.env): {
  appCopyAvailable: () => boolean;
  appCopyTick?: AppCopyTick;
} {
  const disabled = { appCopyAvailable: () => false };
  const {config} = readGiteaConfig(env);
  const sourceReadToken = env.GITEA_APP_COPY_READ_TOKEN?.trim();
  if (!env.APP_CRON_SECRET?.trim() || !env.SUPABASE_URL?.trim() ||
    !env.SUPABASE_SERVICE_ROLE_KEY?.trim() || !config || !sourceReadToken) return disabled;
  const accountAuth = giteaAccountAuthEnabled(env);
  try {
    const git = makeGitCopyForge(config, {sourceReadToken, accountAuth});
    if (spawnSync("git", ["--version"], {stdio:"ignore", timeout:1500}).status !== 0) return disabled;
    const appCopyTick: AppCopyTick = async deadline => {
      if (deadline <= Date.now()) return;
      const tickSignal = AbortSignal.timeout(deadline - Date.now());
      const admin = createServiceRoleClient((input, init) => fetch(input, {
        ...init, signal: AbortSignal.any([tickSignal, AbortSignal.timeout(4_000), ...(init?.signal ? [init.signal] : [])]),
      }));
      await runAppCopyTick({
        store: new CopyStore(admin as unknown as ConstructorParameters<typeof CopyStore>[0]),
        git, db,
        targetProfile: org => orgInfraProfile(org, env),
        adminUrl: profile => infraEnv(profile, env).APPS_DB_ADMIN_URL?.trim(),
        onPublished: accountAuth ? (appId, signal) => syncAppToGitea({
          gitea: makeGiteaClient({...config, fetch: (input, init) => fetch(input, {...init, signal, redirect:"error"})}), admin,
          log: () => undefined,
        }, appId) : undefined,
      }, deadline);
    };
    return {appCopyAvailable: () => true, appCopyTick};
  } catch {
    return disabled;
  }
}
