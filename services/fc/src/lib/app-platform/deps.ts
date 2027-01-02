/**
 * The app platform's dependencies for the business repository: deploy,
 * teardown, the data browser, the file store and logs.
 *
 * Moved out of `src/index.ts` unchanged except that each factory now gets the
 * cloud from {@link resolveAppPlatform} instead of constructing SDK clients,
 * which is what lets `test/app-platform/deploy-contract.test.ts` drive the real
 * wiring against a fake provider.
 *
 * Deploy provisioning deps (FC function + optionally a Postgres schema).
 * Returns a bare `deployUnavailableReason` when FC is unconfigured so
 * deployApp/finalizeDeploy surface a 503 that NAMES the missing variable rather
 * than crashing at import — or, as before, answering with an opaque
 * "deploy provisioning not configured" that costs an SSH session to decode.
 *
 * Two things must be configured, and they are not the same thing:
 *   * the artifact profile (aliyun/oss.ts) — which OSS bucket and credentials the
 *     code zip is staged under. NOT automatically the deployment's default S3
 *     config, which on self-host is a box-local MinIO that FC cannot read.
 *   * APPS_FC_ENDPOINT / ALIYUN_ACCOUNT_ID / ROLE_ARN — without one of them
 *     every FC call fails deep inside the SDK.
 *
 * The apps database is a SEPARATE, softer requirement — only `data_app` needs
 * it. Static apps deploy fine without APPS_DB_ADMIN_URL; asking for one is what
 * raises the error, not merely having the module loaded.
 */
import { readAppsOriginAuthConfig } from "../apps-origin-auth.js";
import { readAppOriginSecurity } from "../provisioning/app-runtime-info.js";
import { startDeploy as startDeployImpl, finalizeDeploy as finalizeDeployImpl, type FinalizeInput } from "../provisioning/app-deploy.js";
import { readAppsAdminUrl } from "../provisioning/app-postgres.js";
import { appSqlWorkbenchConfig, makeAppDataOps, type AppDataOps } from "../provisioning/app-data-db.js";
import { createHash } from "node:crypto";
import type { ResourceTarget } from "../app-environments/resources.js";
import { deleteStagedAppArchives, makeTeardownAppDeps, type TeardownAppDeps } from "../provisioning/app-delete.js";
import type { AppStorageOps } from "../provisioning/app-storage.js";
import {
  appImageReference,
  appImageTag,
  verifyEnvironmentImagePush,
  imageBelongsToApp,
  resolveAppsRegistry,
} from "../provisioning/apps-registry.js";
import { makeAppFcObservabilityReader } from "../provisioning/app-fc-observability.js";
import { makeAppLogsReader } from "../provisioning/app-logs.js";
import { appComputeAccount, resolveAppPlatform, type LogsOps } from "./index.js";
import { infraEnv, InfraProfileError, normalizeInfraProfile, type InfraProfile } from "./infra.js";

/** The profile's environment, or the configuration problem as a reason string. */
function envFor(profile: InfraProfile): { env: NodeJS.ProcessEnv; error?: undefined } | { env?: undefined; error: string } {
  try {
    return { env: infraEnv(profile) };
  } catch (e) {
    if (e instanceof InfraProfileError) return { error: e.message };
    throw e;
  }
}

const FC_ENDPOINT_MISSING =
  "FC endpoint is not configured: set APPS_FC_ENDPOINT, ALIYUN_ACCOUNT_ID, or a ROLE_ARN to derive it from";

/**
 * The app-log destination, and whether it is usable yet.
 *
 * One object shared by the deploy path (which points functions at it) and the
 * read path (which queries it), because those two must never disagree about
 * which logstore an app's logs are in.
 *
 * The configured destination is stable even while SLS is unavailable.
 * Only hand FC a destination after its store has been confirmed. Concurrent
 * deployments share one check, and only success is cached across attempts.
 */
interface AppLogsProvisioner {
  unavailableReason?: string;
  ops?: LogsOps;
  destination?: { project: string; logstore: string };
  config: () => { project: string; logstore: string } | undefined;
  ensure: () => Promise<void>;
}

function buildAppLogsProvisioner(profile: string | null): AppLogsProvisioner {
  const resolved = resolveAppPlatform(profile);
  const logs = resolved.platform?.logs;
  if (!logs?.ops) {
    return {
      unavailableReason: resolved.error ?? logs?.unavailableReason ?? "app logs are not configured",
      config: () => undefined,
      ensure: async () => {},
    };
  }
  const { ops, destination } = logs;
  let ready = false;
  let checking: Promise<void> | undefined;
  return {
    ops,
    destination,
    config: () => ready ? destination : undefined,
    ensure: () => {
      if (ready) return Promise.resolve();
      // One attempt per deployment, with no background retry loop.
      return checking ??= ops.ensureLogStore().then(() => { ready = true; })
        .finally(() => { checking = undefined; });
    },
  };
}

// Built on first use, not at import: this module is imported by tooling that
// has no environment at all, and the memo is only worth anything if the object
// outlives one request.
// One per infra profile: each account has its own log project.
const appLogsProvisionerMemo = new Map<string, AppLogsProvisioner>();
function appLogsProvisioner(profile: InfraProfile): AppLogsProvisioner {
  const name = normalizeInfraProfile(profile);
  const key = name ?? "";
  let memo = appLogsProvisionerMemo.get(key);
  if (!memo) {
    memo = buildAppLogsProvisioner(name);
    appLogsProvisionerMemo.set(key, memo);
  }
  return memo;
}

/** Tests only: forget the memoized log destination after swapping the provider. */
export function resetAppPlatformDepsForTests(): void {
  appLogsProvisionerMemo.clear();
}

/** Read side of the same destination — see {@link buildAppLogsProvisioner}. */
export function makeAppLogsDeps(profile?: InfraProfile) {
  const provisioner = appLogsProvisioner(profile);
  if (!provisioner.ops) {
    return { appLogsUnavailableReason: provisioner.unavailableReason };
  }
  return {
    appLogs: makeAppLogsReader(provisioner.ops),
    appFcObservability: makeAppFcObservabilityReader(provisioner.ops),
    appLogDestination: provisioner.destination,
  };
}

export function makeDeployDeps(profile?: InfraProfile) {
  const profileEnv = envFor(profile);
  if (profileEnv.error) return { deployUnavailableReason: profileEnv.error };
  const env = profileEnv.env;
  const resolved = resolveAppPlatform(profile);
  if (resolved.error) return { deployUnavailableReason: resolved.error };
  const platform = resolved.platform;
  // Same resolution the client uses, so "configured" here and "usable" there
  // cannot drift — including the ROLE_ARN fallback.
  if (!platform.compute.configured()) {
    return { deployUnavailableReason: FC_ENDPOINT_MISSING };
  }
  // Container apps push an image instead of uploading an archive. A deployment
  // with no registry configured keeps working for every other app: only a
  // container deploy is refused, and it is refused naming the variable.
  const registry = resolveAppsRegistry();
  const registryConfig = registry.config;
  const mintImagePush = registry.config
    ? async (appId: string, gitCommitSha: string | null | undefined, tag?: string) => {
        const cfg = registry.config;
        return {
          // Pushed to the host the developer's machine can reach, pulled from
          // whichever host the function can — the same image either way.
          reference: appImageReference(cfg, appId, tag ?? appImageTag(gitCommitSha)),
          registry: cfg.host,
          ...cfg.push,
        };
      }
    : undefined;

  const computeOptions = {
    // What the deployed function logs into the registry with. Deployment-level
    // rather than per-deploy: it is a property of where images live, and the
    // function keeps it after the deploy that set it is long over.
    registryAuth: registry.config
      ? {
          ...registry.config.pull,
          host: registry.config.pullHost,
          network: registry.config.pullNetwork,
          rootCaCertBase64: registry.config.pullCaCertBase64,
        }
      : undefined,
    logs: () => appLogsProvisioner(profile).config(),
  };
  const secureFcOps = () =>
    platform.compute.ops({ ...computeOptions, originAuth: readAppsOriginAuthConfig(env) });
  const appsAdminUrl = env.APPS_DB_ADMIN_URL?.trim() || undefined;
  const appsAppUrl = env.APPS_DB_APP_URL?.trim() || undefined;
  // 30 min: the daemon runs `pnpm install && pnpm build` between minting this
  // URL and using it, and a cold install on a modest laptop outlasts 15.
  const mintUploadUrl = (ossObjectName: string) => platform.objectStore.presignPut(ossObjectName, 1800);

  function checkArchive(r?: ResourceTarget) {
    if (r?.artifactKey && (r.artifactBucket !== platform.bucket || r.region !== platform.region ||
        r.account !== appComputeAccount(platform.region, env) || r.infraProfile !== normalizeInfraProfile(profile))) {
      throw new Error("Deploy archive placement conflict");
    }
  }

  return {
    // The caller's `region` is ignored: `fc_region` must record where the
    // function actually went, which is the apps region, not the deployment's
    // default REGION.
    fcVersions: platform.compute.fcVersions,
    readAppOriginSecurity,
    startDeploy: (a: {
      appId: string;
      region: string;
      buildKind?: string;
      archiveAttemptId?: string;
      resources?: ResourceTarget;
      gitCommitSha?: string | null;
    }) => {
      checkArchive(a.resources);
      return startDeployImpl(
        { mintUploadUrl, mintImagePush, imagePushUnavailable: registry.error },
        { ...a, region: platform.region },
      );
    },
    finalizeDeploy: (a: FinalizeInput) => {
      checkArchive(a.resources);
      return finalizeDeployImpl(
        {
          // The profile's route domain and keyring view: the origin host this
          // finalize writes must be under the account the function lives in.
          readOriginAuth: () => readAppsOriginAuthConfig(env),
          appsAdminUrl,
          appsAppUrl,
          verifyStagedZip: platform.objectStore.verifyStagedZip,
          env,
          fcOps: {
            ensureFunction: (name, args) => secureFcOps().ensureFunction(name, args),
            ensureScopedFunction: (name, args, prepareWrite) => secureFcOps().ensureFunction(name, { ...args, prepareWrite }),
            waitUntilReady: (name, opts) => secureFcOps().waitUntilReady(name, opts),
            ensurePrivateOrigin: (name, target, signal, originKeyInjected) => secureFcOps().ensurePrivateOrigin(name, target, signal, originKeyInjected),
            readHttpTriggerId: (name, signal) => secureFcOps().readHttpTriggerId!(name, signal),
            ensureHttpTrigger: (name, signal) => secureFcOps().ensureHttpTrigger(name, signal),
            ensureCustomDomain: (name, domain, target, signal) => secureFcOps().ensureCustomDomain(name, domain, target, signal),
            setMinInstances: (name, min, signal) => secureFcOps().setMinInstances(name, min, signal),
          },
          ensureLogStore: () => appLogsProvisioner(profile).ensure(),
          logDestination: () => appLogsProvisioner(profile).destination,
          joinsPrivateNetwork: () => platform.compute.joinsPrivateNetwork(),
          // Bound to this deployment's registry, so finalize can tell an image
          // this app's build pushed from any other the registry holds.
          verifyImagePush: registryConfig
            ? (appId, image, tag) => verifyEnvironmentImagePush(registryConfig, appId, image, tag)
            : undefined,
          ownsImage: registryConfig
            ? (appId: string, image: string) => imageBelongsToApp(registryConfig, appId, image)
            : undefined,
        },
        a,
      );
    },
  };
}

/**
 * Deps for browsing an app's own Postgres from the control panel.
 *
 * Separate from makeDeployDeps even though both need APPS_DB_ADMIN_URL: deploy
 * is unavailable without OSS *and* FC, while browsing needs neither. Folding
 * this into that function would make a missing FC endpoint hide the data
 * browser too.
 */
export function makeAppDataDeps(profile?: InfraProfile): { appData?: AppDataOps; appDataUnavailableReason?: string } {
  const profileEnv = envFor(profile);
  if (profileEnv.error) return { appDataUnavailableReason: profileEnv.error };
  const adminUrl = readAppsAdminUrl(profileEnv.env);
  if (!adminUrl) return { appDataUnavailableReason: "APPS_DB_ADMIN_URL is not set" };
  return { appData: makeAppDataOps(adminUrl, undefined, appSqlWorkbenchConfig(profileEnv.env)) };
}

/**
 * Deps for the app file store.
 *
 * Needs only the OSS profile, deliberately not FC: browsing and uploading an
 * app's files has nothing to do with whether the function can be deployed, and
 * folding this into makeDeployDeps would make a missing FC endpoint hide the
 * file browser - the same mistake makeAppDataDeps exists to avoid.
 */
export function makeAppStorageDeps(profile?: InfraProfile): { appStorage?: AppStorageOps; appStorageUnavailableReason?: string } {
  const resolved = resolveAppPlatform(profile);
  if (resolved.error) return { appStorageUnavailableReason: resolved.error };
  return { appStorage: resolved.platform.objectStore.storage() };
}

/** Reclaim each staged ZIP through the account that issued its upload. */
export async function cleanupStagedAppArchives(admin: { from(table: string): any; rpc?(name: string, args: Record<string, unknown>): PromiseLike<{ error: unknown }> }, appId: string, signal?: AbortSignal,
  resources?: ResourceTarget, uninstall = false) {
  if (resources) {
    if (resources.appId !== appId.toLowerCase()) throw Error("Archive owner mismatch");
    const binding = resources.bindings.find(b => b.purpose === "artifact");
    if (!binding) return; // A container-only app may have no OSS allocation.
    const { account, region, artifactBucket: bucket, infraProfile } = resources;
    const { platform } = resolveAppPlatform(infraProfile);
    if (!platform?.inventory || platform.bucket !== bucket || platform.region !== region ||
        !platform.objectStore.deleteArchives) throw new Error("App archive storage is unavailable");
    const keys = new Set<string>();
    const historical = new Set<string>();
    await deleteStagedAppArchives(admin, appId, async (_, page) => {
      for (const key of page) keys.add(key);
    }, signal, resources, historical);
    // Only the historical uninstall contract owns a root ZIP. App deletion
    // rechecks staged attempts for late uploads and never expands that set.
    if (uninstall && binding.manager === "legacy" && resources.functionNamingMode !== "environment_code") {
      keys.add(binding.subpath + "code.zip");
      historical.add(binding.subpath + "code.zip");
    }
    if (!keys.size) return;
    const inventory = platform.inventory({ account, region, bucket });
    const versions = await inventory.versions(bucket, binding.subpath);
    const latest = new Map<string, boolean>();
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const observed: Record<string, string> = {};
    for (const row of versions) {
      if (row.prefix !== binding.subpath || !row.object || row.latest === undefined) throw Error("Invalid archive evidence");
      const key = row.prefix + row.object;
      if (!row.latest || !keys.has(key)) continue;
      if (latest.has(key)) throw Error("Conflicting archive evidence");
      latest.set(key, row.deleted);
      if (!row.deleted && historical.has(key)) observed[hash(key)] = hash(JSON.stringify(row));
    }
    // Never purge versions or remove a delete marker (which can revive old code).
    const live = [...latest].filter(([, deleted]) => !deleted).map(([key]) => key);
    const pinned = binding.evidence?.cleanupVersions;
    if (pinned) {
      // Missing objects and deletion markers are complete. Never adopt a
      // replacement, including an object absent at the first verification.
      if (Object.entries(observed).some(([key, version]) => pinned[key] !== version)) {
        throw Error("Historical archive versions changed");
      }
    } else if (Object.keys(observed).length) {
      // The inventory hash covers all old versions (including markers).
      // Exclude only the exact attempt keys issued after activation.
      const original = versions.filter(row => {
        const key = row.prefix + row.object;
        return !keys.has(key) || historical.has(key);
      }).map(row => JSON.stringify(row)).sort();
      const digest = hash(JSON.stringify(original));
      if (binding.evidence?.version !== digest) throw Error("Historical archive versions changed");
      if (!admin.rpc) throw Error("Archive cleanup checkpoint unavailable");
      signal?.throwIfAborted();
      const { error } = await admin.rpc("pin_environment_archive_cleanup", {
        p_app: resources.appId, p_environment: resources.environmentId, p_generation: resources.generation,
        p_bucket: bucket, p_digest: digest, p_objects: observed,
      });
      if (error) throw Error("Archive cleanup checkpoint unavailable");
    }
    for (let i = 0; i < live.length; i += 100) {
      signal?.throwIfAborted();
      await platform.objectStore.deleteArchives(live.slice(i, i + 100));
    }
    return;
  }
  return deleteStagedAppArchives(admin, appId, async (profile, keys) => {
    const resolved = resolveAppPlatform(profile);
    if (resolved.error) throw new Error("App archive storage is unavailable");
    const { objectStore } = resolved.platform;
    if (!objectStore.deleteArchives) throw new Error("App archive deletion is unavailable");
    await objectStore.deleteArchives(keys);
  }, signal);
}

/**
 * Deps for reclaiming an app's cloud resources on delete.
 *
 * Returned under a `teardownDeps` key, NOT spread flat: both repo factories
 * destructure `teardownDeps` and pass it on as a unit. Returning the bare
 * `{ fcOps, deleteOssObject }` made the spread land those two at the top
 * level, where nothing reads them — so `teardownDeps` was `undefined` on every
 * real request and deleting an app left its FC function, HTTP trigger and OSS
 * artifact in place. The site stayed reachable while the dialog said it had
 * been taken down.
 */
export function makeTeardownDeps(profile?: InfraProfile): { teardownDeps?: TeardownAppDeps } {
  const resolved = resolveAppPlatform(profile);
  if (resolved.error) return {};
  const platform = resolved.platform;
  if (!platform.compute.configured()) return {};
  const fcOps = platform.compute.ops();
  return {
    teardownDeps: makeTeardownAppDeps({ bucket: platform.bucket, s3: platform.objectStore.client, fcOps }),
  };
}

/**
 * Everything the apps repository needs from the cloud, for one infra profile.
 *
 * The repository is handed the default profile's deps flat (as before) plus
 * this, and calls it for an app whose `infra_profile` names another account.
 * Memoized per request by the caller.
 */
export function makeAppPlatformDeps(profile?: InfraProfile) {
  return {
    ...makeDeployDeps(profile),
    ...makeAppDataDeps(profile),
    ...makeAppStorageDeps(profile),
    ...makeAppLogsDeps(profile),
  };
}
export type AppPlatformDeps = ReturnType<typeof makeAppPlatformDeps>;

// The offline inventory reads repository metadata without lifecycle hooks or writes.
export { readRepository as readInventoryRepository } from "../forge/inventory.js";
export { isEnvironmentRepositoryId, isHostedRepositoryId } from "../forge/environment-branches.js";

export { createPromotionForge, requestReviewLinks, type PromotionPin } from "../forge/promotion.js";
