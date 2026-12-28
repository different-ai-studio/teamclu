import { makeCopyReader } from "./gitea/copy-reader.js";
import { makeGitCopyForge } from "./gitea/app-copy.js";
import { makeGiteaClient, readGiteaConfig } from "./gitea/client.js";
import { giteaAccountAuthEnabled } from "./gitea/sync-runner.js";
import { syncAppToGitea, type GiteaSyncDeps } from "./gitea/sync.js";

export function copyForgeFromEnv(env: NodeJS.ProcessEnv) {
  const { config } = readGiteaConfig(env);
  const sourceReadToken = env.GITEA_APP_COPY_READ_TOKEN?.trim();
  if (!config || !sourceReadToken) return undefined;
  try {
    const accountAuth = giteaAccountAuthEnabled(env);
    const reader = makeCopyReader(config, env);
    return {
      git: makeGitCopyForge(config, { sourceReadToken, accountAuth, verifyReader: reader?.verifyIdentity }),
      onPublished:
        accountAuth || reader
          ? (admin: GiteaSyncDeps["admin"], appId: string, signal: AbortSignal) =>
              Promise.allSettled([
                reader
                  ?.sync(admin, appId, signal)
                  .catch(() => console.warn("[copy-reader] publish sync failed, will retry", appId)),
                accountAuth &&
                  syncAppToGitea(
                    {
                      gitea: makeGiteaClient({
                        ...config,
                        fetch: (input, init) => fetch(input, { ...init, signal, redirect: "error" }),
                      }),
                      admin,
                      log: () => undefined,
                    },
                    appId,
                  ),
              ])
          : undefined,
    };
  } catch {
    return undefined;
  }
}
