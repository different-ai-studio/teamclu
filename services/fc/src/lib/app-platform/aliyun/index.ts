/**
 * Alibaba Cloud implementation of {@link AppPlatform}: Function Compute,
 * OSS (through the S3 API) + STS, and SLS.
 *
 * The one module that constructs vendor SDK clients for the app platform.
 * Each client is built lazily, on first use, and per resolution — the same
 * lifetime the call sites gave them before this seam existed, so a request
 * that never touches logs never builds an SLS client, and an endpoint that
 * cannot be resolved still fails where the caller uses it.
 */
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { assertReleaseBucket, assertStagingKey, resolveOssArchive, sealOssArchive, getAppsS3Client, readOssArchiveChecksum, verifyStagedOssZip, resolveAppsOss, type AppsOssProfile } from "./oss.js";
import type { AppStorageOps } from "../../provisioning/app-storage.js";
import { aliyunInventory, verifyRemoval, deleteChildren } from "./inventory.js";
import { aliyunRuntimeDiscovery } from "./runtimes.js";
import { makeAppStorageOps, withContentMd5 } from "./storage.js";
import { makeFcVersions, type FcVersions, type VersionConfig } from "./versions.js";
import { appComputeAccount, getFcClient, getFunctionForVerification, makeFcOps, readAppsFcVpcConfig, resolveFcEndpoint } from "./fc.js";
import { getSlsClient, makeSlsOps, resolveAppsSls } from "./sls.js";
import type {
  AppPlatform,
  AppPlatformResolution,
  ComputeDriver,
  LogsDriver,
  ObjectStoreDriver,
  ReleaseArchiveDriver,
} from "../provider.js";

function inRegion(profile: AppsOssProfile, region: string): AppsOssProfile {
  return region === profile.region ? profile : { ...profile, region };
}

declare module "../provider.js" {
  interface ComputeDriver {
    fcVersions?(expected?: VersionConfig): FcVersions;
  }
}

function aliyunCompute(profile: AppsOssProfile, env: NodeJS.ProcessEnv): ComputeDriver {
  const resourceGroupId = env.APPS_FC_RESOURCE_GROUP_ID?.trim() || undefined;
  let archiveClient: ReturnType<typeof getAppsS3Client> | undefined;
  return {
    fcVersions(expected) {
      const accountId = appComputeAccount(profile.region, env);
      if (!accountId) throw new Error("fc_version_unverified");
      return makeFcVersions(getFcClient(profile), { accountId, region: profile.region }, expected);
    },
    deleteChildren: (r, step, signal, beforeDelete) => deleteChildren(getFcClient(profile), r, step, signal, beforeDelete, resourceGroupId),
    verifyRemoval: (resources, step, target) => verifyRemoval(getFcClient(profile), resources, step, target, resourceGroupId),
    configured: () => !!resolveFcEndpoint(undefined, env),
    joinsPrivateNetwork: () => !!readAppsFcVpcConfig(env),
    ops: (options = {}) => {
      const region = options.region ?? profile.region;
      return makeFcOps(getFcClient(inRegion(profile, region)), {
        ...options,
        bucket: profile.bucket,
        readArchiveChecksum: (key, signal, bucket = profile.bucket, physical) =>
          readOssArchiveChecksum(archiveClient ??= getAppsS3Client(profile), bucket, key, signal, physical),
        role: env.ROLE_ARN,
        resourceGroupId,
        region,
        // Read when a function is created or updated, the only calls that send
        // it: a half-set APPS_FC_VPC_* then fails the deploy that needs it,
        // naming the variables, and not every status read or teardown.
        get vpc() {
          return readAppsFcVpcConfig(env);
        },
        get tagEnvironment() {
          const value = env.APPS_FC_TAG_ENV;
          if (value === undefined) return undefined;
          if (value.length === 0 || value.length > 128 || /[^a-z0-9-]/.test(value)) {
            throw new Error("APPS_FC_TAG_ENV must be a 1–128 character environment name using lowercase letters, digits, or hyphens");
          }
          return value;
        },
      });
    },
    getFunction: async (functionName, region, signal) => {
      const client = getFcClient(inRegion(profile, region));
      return (await getFunctionForVerification(client, functionName, signal)).body;
    },
    getFunctionVersion: async (functionName, region, qualifier, signal) => {
      const client = getFcClient(inRegion(profile, region));
      return (await getFunctionForVerification(client, functionName, signal, qualifier)).body;
    },
    runtimes: aliyunRuntimeDiscovery(region => getFcClient(inRegion(profile, region))),
  };
}

export function aliyunReleaseArchives(profile: AppsOssProfile, client: () => S3Client): ReleaseArchiveDriver {
  return {
    bucket: profile.bucket,
    region: profile.region,
    async prepare(account, key) {
      const storage = client();
      assertStagingKey(key);
      await assertReleaseBucket(storage, profile, account);
      return getSignedUrl(storage as any, new PutObjectCommand({ Bucket: profile.bucket, Key: key }), {
        expiresIn: 900,
      });
    },
    resolve(input) {
      return resolveOssArchive(client(), profile, input);
    },
    seal({ account, key, appId, attemptId, expectedDigest, beforeWrite }) {
      return sealOssArchive(client(), profile, account, key, appId, attemptId, expectedDigest, beforeWrite);
    },
  };
}

function aliyunObjectStore(profile: AppsOssProfile, env: NodeJS.ProcessEnv): ObjectStoreDriver {
  let s3: S3Client | undefined;
  const client = () => (s3 ??= getAppsS3Client(profile));
  return {
    releaseArchives: aliyunReleaseArchives(profile, client),
    verifyStagedZip: (key, signal) => verifyStagedOssZip(client(), profile.bucket, key, signal),
    async presignPut(key, expiresInSeconds) {
      if (key.startsWith("app-releases/")) throw Error("Protected release prefix");
      return getSignedUrl(client() as any, new PutObjectCommand({ Bucket: profile.bucket, Key: key }), {
        expiresIn: expiresInSeconds,
      });
    },
    async deleteArchives(keys) {
      if (keys.some(key => key.startsWith("app-releases/"))) throw Error("Protected release prefix");
      const result = await client().send(withContentMd5(new DeleteObjectsCommand({
        Bucket: profile.bucket,
        Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
      })));
      if (result.Errors?.some(error => error.Code !== "NoSuchKey")) {
        throw new Error("App archive deletion was incomplete");
      }
    },
    get client() {
      return client();
    },
    storage: (): AppStorageOps =>
      makeAppStorageOps(profile, client(), {
        getSignedUrl: (c, command, opts) => getSignedUrl(c as any, command, opts),
        commands: {
          GetObjectCommand,
          PutObjectCommand,
          HeadObjectCommand,
          DeleteObjectCommand,
          DeleteObjectsCommand,
          ListObjectsV2Command,
        },
        env,
      }),
  };
}

function aliyunLogs(profile: AppsOssProfile, env: NodeJS.ProcessEnv): LogsDriver {
  const resolved = resolveAppsSls(env);
  if (resolved.error || !resolved.config) {
    return { unavailableReason: resolved.error ?? "app logs are not configured" };
  }
  const cfg = resolved.config;
  return {
    ops: makeSlsOps(getSlsClient(profile), cfg),
    destination: { project: cfg.project, logstore: cfg.logstore },
  };
}

/**
 * `env` is the infra profile's environment (app-platform/infra.ts); every
 * account-specific read below goes through it, never `process.env`.
 */
export function resolveAliyunAppPlatform(env: NodeJS.ProcessEnv = process.env): AppPlatformResolution {
  const resolved = resolveAppsOss(env);
  if (resolved.error) return { error: resolved.error };
  const profile = resolved.profile;
  let compute: ComputeDriver | undefined;
  let objectStore: ObjectStoreDriver | undefined;
  let logs: LogsDriver | undefined;
  const platform: AppPlatform = {
    inventory: pin => aliyunInventory(profile, pin),
    region: profile.region,
    bucket: profile.bucket,
    get compute() {
      return (compute ??= aliyunCompute(profile, env));
    },
    get objectStore() {
      return (objectStore ??= aliyunObjectStore(profile, env));
    },
    get logs() {
      return (logs ??= aliyunLogs(profile, env));
    },
  };
  return { platform };
}
