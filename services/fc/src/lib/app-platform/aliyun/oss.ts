import Credential, { OIDCRoleArnCredentialsProvider } from "@alicloud/credentials";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { GetBucketAclCommand, GetBucketPolicyCommand, HeadObjectCommand, GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  ACCESS_KEY_ID,
  ACCESS_KEY_SECRET,
  OSS_BUCKET,
  OSS_ENDPOINT,
  OSS_FORCE_PATH_STYLE,
  OSS_REGION,
} from "../../oss.js";
import { appsRegion } from "../region.js";

/** OSS's server-calculated object CRC64 is outside the S3 output model. */
export async function readOssArchiveChecksum(
  client: S3Client, bucket: string, key: string, signal?: AbortSignal,
): Promise<string | undefined> {
  let checksum: string | undefined;
  const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
  command.middlewareStack.add(next => async args => {
    const result = await next(args);
    const response = result.response as { headers?: Record<string, string> };
    checksum = response.headers?.["x-oss-hash-crc64ecma"];
    return result;
  }, { step: "deserialize", priority: "high", name: "ossArchiveChecksum" });
  await client.send(command, { abortSignal: signal });
  return checksum;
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
  if (page.Versions.length !== 1 || v.Key !== Key || !v.IsLatest || !v.VersionId || v.VersionId === "null"
    || !Number.isSafeInteger(v.Size) || v.Size <= 0) throw Error();
  return { id: v.VersionId, size: v.Size };
}

function conditionalPut(Bucket: string, Key: string, Body: Readable, ContentLength: number) {
  const put = new PutObjectCommand({ Bucket, Key, Body, ContentLength, IfNoneMatch: "*", ContentType: "application/zip" });
  put.middlewareStack.add(next => async args => {
    (args.request as { headers: Record<string, string> }).headers["x-oss-forbid-overwrite"] = "true";
    return next(args);
  }, { step: "build", name: "ossForbidReleaseOverwrite" });
  return put;
}

// A versioned staging bucket provides addressable uploads. OSS's native
// forbid-overwrite condition requires a separate, never-versioned bucket.
// S3 GetBucketVersioning returns HTTP 200 without Status for that case.
async function assertUnversioned(client: S3Client, Bucket: string) {
  const result = await client.send(new GetBucketVersioningCommand({ Bucket }));
  if (result.$metadata?.httpStatusCode !== 200 || result.Status !== undefined) throw Error();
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

// The profile pins a separately reviewed, deny-only policy excluding every
// writer other than the publisher. Hash the exact UTF-8 GetBucketPolicy
// response, without parsing/re-serializing or trimming whitespace.
async function assertReleaseAccess(client: S3Client, profile: AppsOssProfile, account: string, Bucket: string) {
  const pin = profile.env?.APPS_RELEASE_OSS_POLICY_SHA256;
  if (!pin || !/^sha256:[a-f0-9]{64}$/.test(pin)) throw Error();
  await assertPrivateAcl(client, Bucket, account);
  const { Policy } = await client.send(new GetBucketPolicyCommand({ Bucket }));
  if (!Policy || "sha256:" + createHash("sha256").update(Policy).digest("hex") !== pin) throw Error();
  const rules = JSON.parse(Policy).Statement;
  if (!Array.isArray(rules) || !rules.length || rules.some(rule => rule?.Effect !== "Deny")) throw Error();
  await assertUnversioned(client, Bucket);
}

export async function assertReleaseBuckets(client: S3Client, profile: AppsOssProfile, account: string) {
  const bucket = profile.env?.APPS_RELEASE_OSS_BUCKET?.trim();
  if (!bucket || profile.bucket === bucket || profile.forcePathStyle) throw Error();
  const { verifiedBucket } = await import("./inventory.js");
  await Promise.all([
    verifiedBucket(profile, account, profile.region, profile.bucket, client),
    verifiedBucket({ ...profile, bucket }, account, profile.region, bucket, client),
  ]);
  const stage = await client.send(new GetBucketVersioningCommand({ Bucket: profile.bucket }));
  if (stage.Status !== "Enabled") throw Error();
  await assertReleaseAccess(client, profile, account, bucket);
  return bucket;
}

async function releaseExists(client: S3Client, Bucket: string, Key: string) {
  try {
    await client.send(new HeadObjectCommand({ Bucket, Key }));
    return true;
  } catch (e: any) {
    if (e?.$metadata?.httpStatusCode === 404) return false;
    throw e;
  }
}

// OSS returns x-oss-version-id outside the AWS response model.
async function getVersion(client: S3Client, Bucket: string, Key: string, VersionId: string | undefined, size: number) {
  const command = new GetObjectCommand({ Bucket, Key, VersionId });
  let ossVersion: string | undefined;
  command.middlewareStack.add(next => async args => {
    const result = await next(args);
    const response = result.response as { headers?: Record<string, string> };
    ossVersion = response.headers?.["x-oss-version-id"];
    return result;
  }, { step: "deserialize", priority: "high", name: "ossReleaseVersion" });
  const reply = await client.send(command);
  const body = reply.Body as Readable;
  if (!body || (reply.VersionId ?? ossVersion) !== VersionId || (ossVersion && ossVersion !== VersionId)
      || reply.ContentLength !== size) {
    body?.destroy();
    throw Error();
  }
  return body;
}

async function hashVersion(client: S3Client, bucket: string, key: string, version: { id: string | undefined; size: number }) {
  const hash = createHash("sha256");
  const stream = await getVersion(client, bucket, key, version.id, version.size);
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    hash.update(chunk);
  }
  if (length !== version.size) throw Error();
  return "sha256:" + hash.digest("hex");
}

/** The daemon can PUT only to stage. A retry may read the same sealed version,
 * never replace it. Re-read the pinned version for the PUT to bound memory. */
export async function sealOssArchive(client: S3Client, profile: AppsOssProfile, account: string, stage: string,
  appId: string, attemptId: string, expectedDigest: string, beforeWrite: () => Promise<void>) {
  const release = await assertReleaseBuckets(client, profile, account);
  const bucket = profile.bucket;
  const version = await singleVersion(client, bucket, stage);
  if (!version) throw Error();
  const digest = await hashVersion(client, bucket, stage, version);
  if (digest !== expectedDigest) throw Error();
  const id = createHash("sha256").update(JSON.stringify([bucket, stage, version.id])).digest("hex");
  const key = `app-releases/${appId}/${attemptId}/${id}/code.zip`;
  if (!await releaseExists(client, release, key)) {
    await beforeWrite();
    if ((await singleVersion(client, bucket, stage))?.id !== version.id) throw Error();
    await assertReleaseAccess(client, profile, account, release);
    const Body = await getVersion(client, bucket, stage, version.id, version.size);
    try {
      await client.send(conditionalPut(release, key, Body, version.size));
    } finally {
      Body.destroy();
    }
  }
  if (await hashVersion(client, release, key, { id: undefined, size: version.size }) !== digest
    || (await singleVersion(client, bucket, stage))?.id !== version.id) throw Error();
  await assertReleaseAccess(client, profile, account, release);
  return { kind: "zip" as const, locator: `oss://${release}/${key}`, digest };
}
