import type { ResourceTarget } from "../app-environments/resources.js";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { normalizeInfraProfile, type InfraProfile } from "../app-platform/infra.js";
import type { AuthMode } from "./app-auth-mode.js";
import { OAUTH_CLIENT_SECRET_KIND } from "./app-secrets.js";
import { assertUuid } from "../app-api/runtime-types.js";
import { appOssObjectName } from "./app-deploy.js";
import type { GotrueOAuthClient } from "./gotrue-oauth.js";
import { resolveAppFunctionName, type FunctionNamingMode } from "../apps-function-identity.js";
import { appDeploymentOriginHost } from "../apps-origin-auth.js";

export type TeardownAppDeps = {
  fcOps?: {
    deleteHttpTrigger?: (functionName: string) => Promise<void>;
    deleteFunction: (functionName: string) => Promise<void>;
    /** Absent on a deployment with no route domain, and on older callers. */
    deleteCustomDomain?: (domainName: string) => Promise<void>;
  };
  deleteOssObject?: (ossObjectName: string) => Promise<void>;
  gotrue?: GotrueOAuthClient;
  /**
   * Retire the app's repo (`AppLifecycleHooks.releaseRepo`): the forge decides
   * whether it hosts one and what is left of it. Absent: the code stays where
   * it is and the stored remote is what the archived workspace points at.
   */
  releaseRepo?: () => Promise<{ archivedRepoUrl: string | null }>;
  deleteSecret?: (kind: string) => Promise<void>;
};

export type TeardownAppInput = {
  appId: string;
  /** Trusted stored identity; older callers may omit the new fields. */
  slug?: string | null;
  fcFunctionName?: string | null;
  appCode?: string | null;
  functionNamingMode?: FunctionNamingMode;
  environmentCode?: string | null;
  fcEndpoint?: string | null;
  authMode?: AuthMode | string | null;
  oauthClientId?: string | null;
  gitRemoteUrl?: string | null;
};

/** Best-effort teardown of deploy-time external resources (§7.2). */
export async function teardownAppResources(
  deps: TeardownAppDeps,
  input: TeardownAppInput,
): Promise<{ archivedRepoUrl: string | null }> {
  const target = { ...input, slug: input.slug ?? null };
  const functionName = resolveAppFunctionName({ ...target, legacyFallback: "uuid" });
  // Validate all identity before the first external mutation, including best-effort cleanup.
  const routeHost = appDeploymentOriginHost(target, input.fcEndpoint);

  if (deps.fcOps && input.functionNamingMode !== "environment_code") {
    try {
      if (deps.fcOps.deleteHttpTrigger) {
        await deps.fcOps.deleteHttpTrigger(functionName);
      }
      await deps.fcOps.deleteFunction(functionName);
    } catch {
      // FC may already be gone; delete must still proceed.
    }
    // Separate try: a custom domain outlives its function, and a quota is
    // account-wide — leaking one per deleted app is how the next create starts
    // failing for an unrelated app.
    if (routeHost && deps.fcOps.deleteCustomDomain) {
      try {
        await deps.fcOps.deleteCustomDomain(routeHost);
      } catch {
        // Same reasoning as above: teardown is best-effort.
      }
    }
  }

  if (deps.deleteOssObject && input.functionNamingMode !== "environment_code") {
    try {
      await deps.deleteOssObject(appOssObjectName(input.appId));
    } catch {
      // Artifact may never have been uploaded.
    }
  }

  const authMode = input.authMode ?? "none";
  if (authMode === "platform" && input.oauthClientId && deps.gotrue) {
    try {
      await deps.gotrue.disableOAuthClient(input.oauthClientId);
    } catch {
      // Client may already be deleted.
    }
  }
  if (authMode === "platform" && deps.deleteSecret) {
    try {
      await deps.deleteSecret(OAUTH_CLIENT_SECRET_KIND);
    } catch {
      // Row cascades on app delete; this is for deployments without the row yet.
    }
  }

  if (!deps.releaseRepo) return { archivedRepoUrl: input.gitRemoteUrl ?? null };
  try {
    return await deps.releaseRepo();
  } catch {
    // The forge is best-effort already; a throw here must not block the DB delete.
    return { archivedRepoUrl: input.gitRemoteUrl ?? null };
  }
}

/** Delete only exact keys reserved before an archive upload URL was issued. */
export async function deleteStagedAppArchives(
  admin: { from(table: string): any },
  appId: string,
  remove: (profile: InfraProfile, keys: string[]) => Promise<void>,
  signal?: AbortSignal,
  resources?: ResourceTarget,
  historical?: Set<string>,
): Promise<void> {
  const pageSize = 100;
  let lastId: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    let query = admin.from("app_lifecycle_operations")
      .select(resources ? "id,snapshot,environment_id,attempt_id" : "id,snapshot").eq("app_id", appId).eq("kind", "deploy")
      .not("snapshot->>archiveAttemptId", "is", null).order("id").limit(pageSize);
    if (lastId) query = query.gt("id", lastId);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) throw new Error("App archive manifest could not be read");
    if (data.length) assertUuid(appId);
    const byProfile = new Map<InfraProfile, string[]>();
    for (const { snapshot, environment_id, attempt_id } of data) {
      const attempt = snapshot?.archiveAttemptId;
      assertUuid(attempt);
      const profile = normalizeInfraProfile(snapshot.infraProfile);
      const keys = byProfile.get(profile) ?? [];
      if (resources) {
        const modern = resources.functionNamingMode === "environment_code";
        const binding = resources.bindings.find(b => b.purpose === "artifact");
        if (!binding || appId.toLowerCase() !== resources.appId || profile !== resources.infraProfile ||
            (environment_id == null ? modern || binding.manager !== "legacy" :
              environment_id !== resources.environmentId || attempt_id !== attempt)) {
          throw new Error("App archive manifest conflicts with environment");
        }
        const key = binding.subpath + (modern ? "" : "deploys/") + attempt + "/code.zip";
        if (!environment_id) historical?.add(key);
        keys.push(key);
      } else {
        keys.push(appOssObjectName(appId, attempt));
      }
      byProfile.set(profile, keys);
    }
    for (const [profile, keys] of byProfile) {
      signal?.throwIfAborted();
      await remove(profile, keys);
    }
    if (data.length < pageSize) return;
    const nextId = data.at(-1)?.id;
    if (typeof nextId !== "string" || (lastId && nextId <= lastId)) throw new Error("App archive manifest cursor did not advance");
    lastId = nextId;
  }
}

export function makeTeardownAppDeps(profile: {
  bucket: string;
  s3: { send: (cmd: unknown) => Promise<unknown> };
  fcOps: TeardownAppDeps["fcOps"];
}): Pick<TeardownAppDeps, "fcOps" | "deleteOssObject"> {
  return {
    fcOps: profile.fcOps
      ? {
          deleteHttpTrigger: profile.fcOps.deleteHttpTrigger?.bind(profile.fcOps),
          deleteFunction: profile.fcOps.deleteFunction.bind(profile.fcOps),
          deleteCustomDomain: profile.fcOps.deleteCustomDomain?.bind(profile.fcOps),
        }
      : undefined,
    // ONE object: the build artifact at `apps/<appId>/code.zip`.
    //
    // The app's files, under the separate `app-files/<appId>/` prefix, are
    // deliberately NOT touched - same treatment as its Postgres schema (§7.2 of
    // the first-class design): that is the user's data, deleting it is
    // irreversible, and we hold no backup. The two live under different
    // top-level prefixes precisely so the tidy-looking "delete this app's
    // prefix" cannot be written by accident. If you are here to add a sweep,
    // read docs/specs/2026-09-09-app-storage-design.md §6 first.
    deleteOssObject: async (ossObjectName) => {
      await profile.s3.send(
        new DeleteObjectCommand({ Bucket: profile.bucket, Key: ossObjectName }),
      );
    },
  };
}
