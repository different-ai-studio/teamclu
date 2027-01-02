import Credential, { OIDCRoleArnCredentialsProvider } from "@alicloud/credentials";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { GetBucketAclCommand, HeadObjectCommand, GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  ACCESS_KEY_ID,
  ACCESS_KEY_SECRET,
  OSS_BUCKET,
  OSS_ENDPOINT,
  OSS_FORCE_PATH_STYLE,
  OSS_REGION,
} from "../../oss.js";
import { isZipArtifact, validArchiveSource, type ZipArtifact } from "../../app-environments/archive-evidence.js";
import { ApiError } from "../../http-utils.js";
import type { ReleaseArchiveDriver } from "../provider.js";
import { appsRegion } from "../region.js";
import { readDeployZip } from "./deploy-zip.js";

/** OSS's server-calculated object CRC64 is outside the S3 output model. */
export async function readOssArchiveChecksum(
  client: S3Client, bucket: string, key: string, signal?: AbortSignal,
  physical?: Pick<ZipArtifact, "versionId" | "size">,
): Promise<string | undefined> {
  // HEAD the unversioned address FC will actually fetch. Comparing only the
  // CRC cannot distinguish a superseding version with identical bytes.
  const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
  const headers = nativeHeaders(command);
  const reply = await client.send(command, { abortSignal: signal });
  if (physical && (headers.version(reply.VersionId) !== physical.versionId || reply.ContentLength !== physical.size)) {
    return undefined;
  }
  return headers.crc64();
}

/** Legacy deployments still use their reserved staging key directly. */
export async function verifyStagedOssZip(
  client: S3Client, bucket: string, key: string, signal?: AbortSignal,
): Promise<string> {
  const deadline = AbortSignal.timeout(60_000);
  const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const command = new GetObjectCommand({ Bucket: bucket, Key: key });
    const headers = nativeHeaders(command);
    const reply = await client.send(command, { abortSignal });
    if (!reply.Body) throw Error();
    await readDeployZip(reply.Body as Readable, reply.ContentLength, abortSignal);
    const checksum = headers.crc64();
    if (!checksum || !/^[0-9]{1,20}$/.test(checksum) || BigInt(checksum) > (1n << 64n) - 1n) throw Error();
    return checksum;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "archive_unverified", "The deployment archive could not be verified");
  }
}

/**
 * Where an app's built code artifact (`apps/<appId>/code.zip`) is staged, and
 * with which credentials — for BOTH the presigned upload the daemon PUTs to
 * and the OSS object Function Compute reads the code from.
 *
 * Why this is not simply the deployment's default S3 config: on self-host the
 * default one is MinIO (`ACCESS_KEY_ID`/`ACCESS_KEY_SECRET` are the MinIO root
 * credentials, `ENDPOINT` is `https://s3.<host>`, `S3_FORCE_PATH_STYLE=1`).
 * Alibaba Function Compute cannot read code out of a box-local MinIO bucket, so
 * a self-host deployment that wants app deploys needs a SECOND, real Alibaba
 * OSS profile alongside the MinIO one. On the Alibaba FC target both are the
 * same account and no new configuration is needed at all.
 */
interface AppsOssLocation {
  bucket: string;
  region: string;
  endpoint: string;
  /** Only MinIO needs path-style addressing; Alibaba OSS is virtual-host. */
  forcePathStyle: boolean;
}

type AppsRrsa = {
  provider: OIDCRoleArnCredentialsProvider;
  client: InstanceType<typeof Credential.default>;
  stsEndpoint: string;
};

export type AppsOssProfile = AppsOssLocation & {
  /**
   * The environment this profile was resolved from — the infra profile's
   * (app-platform/infra.ts), so the FC / SLS clients built from this profile
   * read their endpoint, account and role from the same account.
   */
  env?: Env;
} & (
  { accessKeyId: string; accessKeySecret: string; rrsa?: never }
  | { accessKeyId?: never; accessKeySecret?: never; rrsa: AppsRrsa }
);

export type AppsOssResolution =
  | { profile: AppsOssProfile; error?: undefined }
  | { profile?: undefined; error: string };

type Env = NodeJS.ProcessEnv;

const trimmed = (v: string | undefined) => v?.trim() || "";

let cachedRrsa: { key: string; rrsa: AppsRrsa } | undefined;

/**
 * Attach the environment a profile was resolved from, non-enumerable: it holds
 * every credential in the process, and a profile that is logged, compared or
 * serialized must not carry it along.
 */
function withEnv(profile: Omit<AppsOssProfile, "env">, env: Env): AppsOssProfile {
  return Object.defineProperty(profile, "env", { value: env, enumerable: false }) as AppsOssProfile;
}

function resolveAppsRrsa(env: Env): AppsOssResolution {
  const role = trimmed(env.ALIBABA_CLOUD_ROLE_ARN);
  const issuer = trimmed(env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN);
  const token = trimmed(env.ALIBABA_CLOUD_OIDC_TOKEN_FILE);
  if (!role || !issuer || !token) {
    return { error: "App RRSA requires ALIBABA_CLOUD_ROLE_ARN, ALIBABA_CLOUD_OIDC_PROVIDER_ARN, and ALIBABA_CLOUD_OIDC_TOKEN_FILE" };
  }
  const bucket = trimmed(env.APPS_OSS_BUCKET);
  if (!bucket) return { error: "App RRSA requires APPS_OSS_BUCKET" };

  const region = appsRegion(env);
  const stsEndpoint = `sts-vpc.${region}.aliyuncs.com`;
  const key = JSON.stringify([role, issuer, token, stsEndpoint]);
  if (cachedRrsa?.key !== key) {
    const provider = OIDCRoleArnCredentialsProvider.builder()
      .withRoleArn(role)
      .withOIDCProviderArn(issuer)
      .withOIDCTokenFilePath(token)
      .withStsEndpoint(stsEndpoint)
      .build();
    cachedRrsa = {
      key,
      rrsa: { provider, client: new Credential.default(null, provider), stsEndpoint },
    };
  }
  return {
    profile: withEnv({
      bucket,
      region,
      endpoint: trimmed(env.APPS_OSS_ENDPOINT) || `https://oss-${region}.aliyuncs.com`,
      forcePathStyle: false,
      rrsa: cachedRrsa.rrsa,
    }, env),
  };
}

export function appsOpenApiCredentials(profile?: AppsOssProfile) {
  if (profile?.rrsa) return { credential: profile.rrsa.client };
  return {
    accessKeyId: profile?.accessKeyId ?? (profile?.env ?? process.env).ACCESS_KEY_ID,
    accessKeySecret: profile?.accessKeySecret ?? (profile?.env ?? process.env).ACCESS_KEY_SECRET,
  };
}

export async function appsRequestCredentials(profile: AppsOssProfile) {
  if (profile.rrsa) {
    const session = await profile.rrsa.provider.getSession();
    return {
      accessKeyId: session.accessKeyId,
      accessKeySecret: session.accessKeySecret,
      securityToken: session.securityToken,
      expiration: new Date(session.expiration),
    };
  }
  return {
    accessKeyId: profile.accessKeyId,
    accessKeySecret: profile.accessKeySecret,
    securityToken: undefined,
    expiration: undefined,
  };
}

/**
 * Resolve the apps artifact profile, or explain what is missing.
 *
 * Returning the reason rather than a bare null is deliberate: the failure this
 * replaces surfaced to the user as `deploy provisioning not configured`, which
 * named no variable and cost an SSH session to diagnose.
 */
export function resolveAppsOss(env: Env = process.env): AppsOssResolution {
  const credentialMode = trimmed(env.APPS_ALIYUN_CREDENTIAL_MODE);
  if (credentialMode === "rrsa") return resolveAppsRrsa(env);
  if (credentialMode) return { error: "Unsupported APPS_ALIYUN_CREDENTIAL_MODE" };
  const dedicatedKey = trimmed(env.APPS_ACCESS_KEY_ID);

  // --- Dedicated profile: apps live in a different account than the default
  // S3 config (the self-host shape). Nothing is inherited from ENDPOINT /
  // S3_FORCE_PATH_STYLE — inheriting them is precisely how app code would get
  // presigned into MinIO with an Alibaba key and 403 on upload.
  if (dedicatedKey) {
    const secret = trimmed(env.APPS_ACCESS_KEY_SECRET);
    if (!secret) {
      return { error: "APPS_ACCESS_KEY_ID is set but APPS_ACCESS_KEY_SECRET is empty" };
    }
    const bucket = trimmed(env.APPS_OSS_BUCKET);
    if (!bucket) {
      return {
        error:
          "APPS_ACCESS_KEY_ID is set but APPS_OSS_BUCKET is empty — app code cannot fall back to BUCKET, which belongs to the default (possibly MinIO) endpoint",
      };
    }
    const region = appsRegion(env);
    return {
      profile: withEnv({
        bucket,
        region,
        endpoint: trimmed(env.APPS_OSS_ENDPOINT) || `https://oss-${region}.aliyuncs.com`,
        accessKeyId: dedicatedKey,
        accessKeySecret: secret,
        forcePathStyle: false,
      }, env),
    };
  }

  // --- Shared profile: one account for everything (the Alibaba FC target).
  const accessKeyId = ACCESS_KEY_ID(env);
  const accessKeySecret = ACCESS_KEY_SECRET(env);
  if (!accessKeyId || !accessKeySecret) {
    return { error: "ACCESS_KEY_ID / ACCESS_KEY_SECRET are not set" };
  }
  // A bucket override alone is fine (same account, separate bucket for app
  // code); a REGION override alone is not, because ENDPOINT still points at the
  // old region and FC would be handed a cross-region code location.
  if (trimmed(env.APPS_REGION) && trimmed(env.APPS_REGION) !== OSS_REGION(env)) {
    return {
      error:
        `APPS_REGION (${trimmed(env.APPS_REGION)}) differs from REGION (${OSS_REGION(env)}) without a dedicated apps profile — also set APPS_ACCESS_KEY_ID / APPS_ACCESS_KEY_SECRET / APPS_OSS_BUCKET`,
    };
  }
  return {
    profile: withEnv({
      bucket: trimmed(env.APPS_OSS_BUCKET) || OSS_BUCKET(env),
      region: OSS_REGION(env),
      endpoint: OSS_ENDPOINT(env),
      accessKeyId,
      accessKeySecret,
      forcePathStyle: OSS_FORCE_PATH_STYLE(env),
    }, env),
  };
}

/** S3 client for the app-artifact bucket — never the default team-blobs one. */
export function getAppsS3Client(profile: AppsOssProfile): S3Client {
  return new S3Client({
    region: profile.region,
    endpoint: profile.endpoint,
    credentials: async () => {
      const credentials = await appsRequestCredentials(profile);
      return {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.accessKeySecret,
        sessionToken: credentials.securityToken,
        expiration: credentials.expiration,
      };
    },
    forcePathStyle: profile.forcePathStyle,
    // Alibaba OSS does not implement AWS's flexible-checksum extension, and
    // since aws-sdk v3.729 the default is `WHEN_SUPPORTED` — which adds
    // `x-amz-sdk-checksum-algorithm` and `x-amz-checksum-crc32` to every
    // PutObject. On a PRESIGNED put those land in the SIGNED query string, and
    // the value is the CRC32 of the body known at signing time: nothing. The
    // browser then uploads the real bytes against a signature that promises an
    // empty payload.
    //
    // Measured 2026-09-10: OSS ACCEPTS such a PUT and answers 200, so this is
    // hardening rather than a fix — the parameters describe a payload that is
    // not the one being sent, and nothing promises OSS keeps ignoring them.
    // (The upload failure that prompted this was the bucket having no CORS
    // rule at all; the preflight never reached the PUT.)
    //
    // `WHEN_REQUIRED` keeps checksums for the operations that genuinely need
    // one and adds none otherwise. Harmless against real S3; the difference is
    // only that an optional checksum is no longer volunteered.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/** Only a single, non-null, live version can prove the upload for this attempt.
 * The version id is provider data. It never travels through the daemon. */
async function singleVersion(client: S3Client, Bucket: string, Key: string) {
  const page = await client.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key, MaxKeys: 2 }));
  if (page.IsTruncated !== false || page.DeleteMarkers?.length || page.CommonPrefixes?.length) throw Error();
  if (!page.Versions?.length) return null;
  const [v] = page.Versions;
  if (page.Versions.length !== 1 || v.Key !== Key || !v.IsLatest || !validVersion(v.VersionId)
    || !Number.isSafeInteger(v.Size) || v.Size < 0) throw Error();
  return { id: v.VersionId, size: v.Size };
}

// SDK v3 decodes both native OSS "private" and "public-read-write" into
// Grants:[{}]. Capture the native response before deserialization. Only
// accept one unambiguous grant. Never include policy or ACL data in errors.
async function assertPrivateAcl(client: S3Client, Bucket: string, account: string) {
  const command = new GetBucketAclCommand({ Bucket });
  let nativePrivate = false;
  command.middlewareStack.addRelativeTo(next => async args => {
    const result = await next(args);
    const response = result.response as { body: Readable };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw Error();
      chunks.push(chunk);
    }
    const xml = Buffer.concat(chunks).toString("utf8");
    nativePrivate = !xml.includes("<!") && /<AccessControlList>\s*<Grant>private<\/Grant>\s*<\/AccessControlList>/.test(xml);
    response.body = Readable.from(chunks);
    return result;
  }, { relation: "after", toMiddleware: "deserializerMiddleware", name: "ossReleaseAcl" });
  const { Owner, Grants } = await client.send(command);
  if (!account || Owner?.ID !== account || Grants?.length !== 1) throw Error();
  const [grant] = Grants;
  if (nativePrivate && Object.keys(grant).length === 0) return;
  if (grant.Permission !== "FULL_CONTROL" || grant.Grantee?.ID !== account
      || grant.Grantee.Type !== "CanonicalUser" || grant.Grantee.URI || grant.Grantee.EmailAddress) throw Error();
}

export async function assertReleaseBucket(client: S3Client, profile: AppsOssProfile, account: string) {
  const Bucket = profile.bucket;
  if (profile.forcePathStyle) throw Error();
  const { verifiedBucket } = await import("./inventory.js");
  await verifiedBucket(profile, account, profile.region, Bucket, client);
  await assertPrivateAcl(client, Bucket, account);
  const result = await client.send(new GetBucketVersioningCommand({ Bucket }));
  if (result.$metadata?.httpStatusCode !== 200 || result.Status !== "Enabled") throw Error();
}

const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const stagingKey = new RegExp("^(?:env-deployments/" + uuid + "|apps/" + uuid + "/deploys)/(" + uuid + ")/code\\.zip$");

export function assertStagingKey(key: string) {
  if (!stagingKey.test(key)) throw Error();
}

function releasePrefix(appId: string, attemptId: string) {
  const valid = new RegExp("^" + uuid + "$");
  if (!valid.test(appId) || !valid.test(attemptId)) throw Error();
  return `app-releases/${appId}/${attemptId}/`;
}

function validVersion(value: string | undefined): value is string {
  return typeof value === "string" && /^[!-~]{1,1024}$/.test(value) && value !== "null";
}

// OSS returns native version and CRC headers outside the S3 response model.
function nativeHeaders(command: Pick<S3Client, "middlewareStack">) {
  let headers: Record<string, string> = {};
  command.middlewareStack.add(next => async args => {
    const result = await next(args);
    headers = (result.response as { headers?: Record<string, string> }).headers ?? {};
    return result;
  }, { step: "deserialize", priority: "high", name: "ossReleaseHeaders" });
  return {
    version(s3?: string) {
      const native = headers["x-oss-version-id"];
      if (s3 !== undefined && native !== undefined && native !== s3) throw Error();
      const id = s3 ?? native;
      if (!validVersion(id)) throw Error();
      return id;
    },
    crc64: () => headers["x-oss-hash-crc64ecma"],
  };
}

type Version = { id: string; size: number };

async function getVersion(client: S3Client, Bucket: string, Key: string, version: Version, signal?: AbortSignal) {
  const command = new GetObjectCommand({ Bucket, Key, VersionId: version.id });
  const headers = nativeHeaders(command);
  const reply = await client.send(command, { abortSignal: signal });
  const body = reply.Body as Readable;
  try {
    if (!body || headers.version(reply.VersionId) !== version.id || reply.ContentLength !== version.size) throw Error();
    return { body, crc64: headers.crc64() };
  } catch (error) {
    body?.destroy();
    throw error;
  }
}

async function verifyVersion(client: S3Client, bucket: string, key: string, version: Version, digest: string,
  checkZip = false) {
  const hash = createHash("sha256");
  const signal = checkZip ? AbortSignal.timeout(60_000) : undefined;
  const { body, crc64 } = await getVersion(client, bucket, key, version, signal);
  let length = 0;
  if (checkZip) {
    const bytes = await readDeployZip(body, version.size, signal);
    length = bytes.length;
    hash.update(bytes);
  } else {
    for await (const chunk of body) {
      length += chunk.length;
      hash.update(chunk);
    }
  }
  if (length !== version.size || "sha256:" + hash.digest("hex") !== digest) throw Error();
  return crc64;
}

async function assertSingle(client: S3Client, bucket: string, key: string, version: Version) {
  const current = await singleVersion(client, bucket, key);
  if (current?.id !== version.id || current.size !== version.size) throw Error();
}

// Versioned OSS does not support conditional creation. Reject any competing
// versions before returning a receipt, including writes racing the readback.
async function publish(client: S3Client, bucket: string, source: string, version: Version,
  key: string, digest: string, beforeWrite: () => Promise<void>, reuse: boolean): Promise<ZipArtifact> {
  let sealed = await singleVersion(client, bucket, key);
  if (sealed && !reuse) throw Error();
  if (!sealed) {
    await beforeWrite();
    if (await singleVersion(client, bucket, key)) throw Error();
    const { body } = await getVersion(client, bucket, source, version);
    try {
      const command = new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentLength: version.size, ContentType: "application/zip",
      });
      const headers = nativeHeaders(command);
      const result = await client.send(command);
      sealed = { id: headers.version(result.VersionId), size: version.size };
    } finally {
      body.destroy();
    }
  }
  if (sealed.size !== version.size) throw Error();
  const crc64 = await verifyVersion(client, bucket, key, sealed, digest);
  const artifact = { kind: "zip", locator: `oss://${bucket}/${key}`, digest, versionId: sealed.id, crc64, size: sealed.size };
  if (!isZipArtifact(artifact)) throw Error();
  await assertSingle(client, bucket, key, sealed);
  return artifact;
}

export async function sealOssArchive(client: S3Client, profile: AppsOssProfile, account: string, stage: string,
  appId: string, attemptId: string, expectedDigest: string, beforeWrite: () => Promise<void>) {
  const bucket = profile.bucket;
  const prefix = releasePrefix(appId, attemptId);
  if (stagingKey.exec(stage)?.[1] !== attemptId || (stage.startsWith("apps/") && !stage.startsWith(`apps/${appId}/`))) throw Error();
  await assertReleaseBucket(client, profile, account);
  const version = await singleVersion(client, bucket, stage);
  if (!version) throw Error();
  await verifyVersion(client, bucket, stage, version, expectedDigest, true);
  const id = createHash("sha256").update(JSON.stringify([bucket, stage, version.id])).digest("hex");
  const artifact = await publish(client, bucket, stage, version, prefix + id + "/code.zip", expectedDigest, async () => {
    await assertSingle(client, bucket, stage, version);
    await assertReleaseBucket(client, profile, account);
    await beforeWrite();
  }, true);
  await assertSingle(client, bucket, stage, version);
  await assertReleaseBucket(client, profile, account);
  return artifact;
}

async function currentVersion(client: S3Client, Bucket: string, Key: string) {
  const command = new HeadObjectCommand({ Bucket, Key });
  const headers = nativeHeaders(command);
  try {
    const result = await client.send(command);
    return headers.version(result.VersionId);
  } catch (error: any) {
    if (error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

export async function resolveOssArchive(client: S3Client, profile: AppsOssProfile,
  { account, appId, attemptId, artifact, beforeWrite }: Parameters<ReleaseArchiveDriver["resolve"]>[0]): Promise<ZipArtifact> {
  const bucket = profile.bucket;
  const prefix = releasePrefix(appId, attemptId);
  const root = `oss://${bucket}/`;
  const { locator, digest, versionId, crc64, size } = artifact;
  const key = locator.slice(root.length);
  if (!validArchiveSource(bucket, key, artifact, { appId, attemptId })) throw Error();
  const version = { id: versionId, size };
  await assertReleaseBucket(client, profile, account);
  if (await verifyVersion(client, bucket, key, version, digest, true) !== crc64) throw Error();
  // HEAD only identifies which version FC would fetch. Trust the pinned GET.
  if (await currentVersion(client, bucket, key) === versionId) return artifact;
  const sibling = prefix + randomBytes(32).toString("hex") + "/code.zip";
  const restored = await publish(client, bucket, key, version, sibling, digest, async () => {
    await assertReleaseBucket(client, profile, account);
    await beforeWrite();
  }, false);
  if (restored.crc64 !== crc64) throw Error();
  await assertReleaseBucket(client, profile, account);
  return restored;
}
