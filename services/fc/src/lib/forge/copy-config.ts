import { makeGitCopyForge } from "./gitea/app-copy.js";
import { makeGiteaClient, readGiteaConfig } from "./gitea/client.js";
import { giteaAccountAuthEnabled } from "./gitea/sync-runner.js";
import { syncAppToGitea, type GiteaSyncDeps } from "./gitea/sync.js";

export function copyForgeFromEnv(env: NodeJS.ProcessEnv) {
  const {config} = readGiteaConfig(env);
  const sourceReadToken = env.GITEA_APP_COPY_READ_TOKEN?.trim();
  if (!config || !sourceReadToken) return undefined;
  try {
    const accountAuth = giteaAccountAuthEnabled(env);
    return {
      git: makeGitCopyForge(config, {sourceReadToken, accountAuth}),
      onPublished: accountAuth ? (admin: GiteaSyncDeps["admin"], appId: string, signal: AbortSignal) =>
        syncAppToGitea({
          gitea: makeGiteaClient({...config, fetch: (input, init) => fetch(input, {...init, signal, redirect:"error"})}),
          admin,
          log: () => undefined,
        }, appId) : undefined,
    };
  } catch {
    return undefined;
  }
}
