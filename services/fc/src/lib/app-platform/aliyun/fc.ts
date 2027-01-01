import { isInternalApiVariable } from '../../app-api/internal-variables.js';
import { validArchiveSource, type ZipArtifact } from "../../app-environments/archive-evidence.js";
import { checkedLogDestination } from "../../provisioning/app-logs.js";
import { appManagedOriginHost, resolveAppFunctionName } from "../../apps-function-identity.js";
import { privateFcTriggerUrl, originJwks, ORIGIN_VERSION_HEADER, ORIGIN_VERSION_CLAIM_MAPPING, type OriginAuthConfig, type OriginTarget, type OriginSecuritySummary } from "../../apps-origin-auth.js";
import FcClient, * as $fc from "@alicloud/fc20230330";
import { Config } from "@alicloud/openapi-client";
import { isDeepStrictEqual } from "node:util";
import { RuntimeOptions } from "@alicloud/tea-util";
import type { VersionConfig } from "./versions.js";
import { normalizedVersionConfig, type StableEntry } from "../../app-environments/fc-adopt.js";
import type { FcTarget, VersionRef } from "../../app-environments/fc-state.js";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { appsRegion } from "../region.js";
import { appsOpenApiCredentials, type AppsOssProfile } from "./oss.js";
import { imageForPull, type RegistryPullNetwork } from "../../provisioning/apps-registry.js";
import { ApiError } from "../../http-utils.js";
import {
  isContainerKind,
  resolveLayers,
  type AppDeployDeclaration,
  type AppStartSpec,
} from "../../provisioning/app-runtime-spec.js";
import type { FunctionDeployVerifier } from "../provider.js";
import { FunctionArchiveRejectedError, FunctionNotReadyError, FunctionWriteRejectedError, type FunctionReadiness } from "../provider.js";

type FcClientInstance = InstanceType<typeof FcClient.default>;

// The function's region, which is the apps region — NOT necessarily the
// deployment's default `REGION`. On self-host that one labels a MinIO client
// and has nothing to do with where the app function runs.
const REGION = (env: NodeJS.ProcessEnv = process.env) => appsRegion(env);

/** Pull the account id out of a RAM role ARN: `acs:ram::<accountId>:role/<name>`. */
export function accountIdFromRoleArn(arn: string | undefined): string | null {
  const m = /^acs:ram::(\d+):/.exec((arn ?? "").trim());
  return m ? m[1] : null;
}

/**
 * FC 3.0 data-plane host, which is ACCOUNT-scoped:
 * `<accountId>.<region>.fc.aliyuncs.com`. The OSS `ENDPOINT` env (oss.ts) is a
 * different host and is NOT reusable.
 *
 * Resolution order: an explicit `APPS_FC_ENDPOINT`, then `ALIYUN_ACCOUNT_ID`,
 * then the account id embedded in `ROLE_ARN` — which every deployment that can
 * talk to OSS already has, so app deploys need no new configuration at all.
 *
 * The override is NOT called `FC_ENDPOINT`: that name is reserved by Alibaba
 * Function Compute, which rejects the whole deploy with
 * `InvalidArgument: The environment variable name 'FC_ENDPOINT' is reserved`.
 */
export function resolveFcEndpoint(region?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  region ??= REGION(env);
  const explicit = env.APPS_FC_ENDPOINT?.trim();
  if (explicit) {
    const hostname = new URL(explicit.includes("://") ? explicit : `https://${explicit}`).hostname;
    // Alibaba endpoints carry their region. A private proxy has no discoverable
    // region, so it belongs only to the configured apps region, never any region
    // a catalog caller happens to request.
    const endpointRegion = /(?:^|\.)([a-z0-9-]+?)(?:-internal)?\.fc(?:-internal)?\.aliyuncs\.com$/.exec(hostname)?.[1] ?? REGION(env);
    if (endpointRegion !== region) {
      throw Object.assign(new Error("FC endpoint does not match the requested region"), {
        code: "FcEndpointRegionMismatch",
      });
    }
    return explicit;
  }
  const accountId =
    env.ALIYUN_ACCOUNT_ID?.trim() || accountIdFromRoleArn(env.ROLE_ARN);
  return accountId ? `${accountId}.${region}.fc.aliyuncs.com` : null;
}

export function fcEndpoint(region?: string, env: NodeJS.ProcessEnv = process.env): string {
  const endpoint = resolveFcEndpoint(region, env);
  // Without any of them the composed host used to come out as the literal
  // "undefined.<region>.fc.aliyuncs.com" and every call failed with a DNS
  // error that named no variable at all. Fail with the config problem instead.
  if (!endpoint) {
    throw new Error(
      "FC endpoint is not configured: set APPS_FC_ENDPOINT, ALIYUN_ACCOUNT_ID, or a ROLE_ARN to derive it from",
    );
  }
  return endpoint;
}

// FC serializes "no scaling configured" as an explicit null. The SDK cast
// drops null fields, making this indistinguishable from a malformed response.
// Normalize only a successful, single-page, function-scoped read before cast.
class AppFcClient extends FcClient.default {
  override async callApi(...args: Parameters<FcClientInstance["callApi"]>) {
    const [params, request] = args;
    const result = await super.callApi(...args);
    if (params.action === "ListScalingConfigs" && request.query?.functionName &&
        request.query.nextToken == null && result.statusCode === 200 &&
        result.body?.nextToken == null && result.body?.scalingConfigs === null) {
      return { ...result, body: { ...result.body, scalingConfigs: [] } };
    }
    return result;
  }
}

/**
 * `profile` carries the Alibaba credentials the app artifacts live under. It is
 * optional only so tests and any legacy caller keep working; production passes
 * the resolved profile, because on a deployment whose default `ACCESS_KEY_ID`
 * is MinIO's, those credentials do not authenticate against the FC API at all.
 */
export function getFcClient(profile?: AppsOssProfile): FcClientInstance {
  const env = profile?.env ?? process.env;
  const endpoint = fcEndpoint(profile?.region, env);
  return new AppFcClient(new Config({
    ...appsOpenApiCredentials(profile),
    regionId: profile?.region ?? REGION(env),
    endpoint,
  }) as any);
}

/** VPC attachment for deployed app functions (required when APPS_DB_APP_URL is set). */
export interface AppsFcVpcConfig {
  vpcId: string;
  vSwitchIds: string[];
  securityGroupId: string;
}

/**
 * Read APPS_FC_VPC_ID / APPS_FC_VSWITCH_ID / APPS_FC_SECURITY_GROUP_ID.
 *
 * Deployed data_app functions run on external FC and reach App Postgres via
 * APPS_DB_APP_URL (typically an RDS internal endpoint). Without VPC attachment
 * the function cannot route to that host even when DATABASE_URL is correct.
 */
export function readAppsFcVpcConfig(env: NodeJS.ProcessEnv = process.env): AppsFcVpcConfig | undefined {
  const vpcId = env.APPS_FC_VPC_ID?.trim();
  const vSwitchId = env.APPS_FC_VSWITCH_ID?.trim();
  const securityGroupId = env.APPS_FC_SECURITY_GROUP_ID?.trim();
  const set = [vpcId, vSwitchId, securityGroupId].filter(Boolean);
  if (set.length === 0) return undefined;
  if (set.length < 3) {
    throw new Error(
      "APPS_FC_VPC_ID, APPS_FC_VSWITCH_ID, and APPS_FC_SECURITY_GROUP_ID must all be set together",
    );
  }
  return { vpcId: vpcId!, vSwitchIds: [vSwitchId!], securityGroupId: securityGroupId! };
}

export interface FcOpsConfig {
  /** Server-resolved persisted mode. Admission flags never select this branch. */
  fcEntry?: { mode: "adopting" } | { mode: "stable"; ref: VersionRef; origin: OriginTarget;
    endpoint: string; triggerId: string; minInstances: 0 | 1 };
  readArchiveChecksum?: (key: string, signal?: AbortSignal, bucket?: string,
    physical?: Pick<ZipArtifact, "versionId" | "size">) => Promise<string | undefined>;
  /** Server-only origin credentials. Required only for entrypoint operations. */
  originAuth?: OriginAuthConfig;
  bucket: string;
  role: string | undefined;
  region: string;
  /** Optional FC resource group for new functions. Existing functions are never moved. */
  resourceGroupId?: string;
  /**
   * How a deployed container function logs into the image registry, and the
   * host it reaches it on. Absent on a deployment with no registry — which is
   * every deployment that has no container apps.
   */
  registryAuth?: {
    username: string;
    password: string;
    host?: string;
    network?: RegistryPullNetwork;
    rootCaCertBase64?: string;
  };
  /** When set, every app function create/update joins this VPC. */
  vpc?: AppsFcVpcConfig;
  /** Trusted deployment environment for tagging new FC resources. */
  tagEnvironment?: string;
  /**
   * Where the function's own output goes. Omitted (the state every app was in
   * until 2026-09) means Function Compute keeps NO logs at all: not in the
   * console, not through any API, so "why does my app 500" has no answer.
   *
   * A getter, not a value: the destination has to exist before a function may
   * point at it, and the caller only learns whether it does when it tries to
   * create it. Returning undefined after that failed is what keeps a missing
   * SLS permission from turning every deploy into a hard failure.
   */
  logs?: () => { project: string; logstore: string } | undefined;
}
// Pass only the expected version configuration. UpdateFunction omits the
// creation defaults, so a drifted role or resource limit will fail readback.
function candidateConfig(body: VersionConfig, role: string | undefined): VersionConfig {
  const { runtime, environmentVariables, internetAccess, vpcConfig, logConfig, customRuntimeConfig, layers } = body;
  return { runtime, environmentVariables, internetAccess, vpcConfig, logConfig, customRuntimeConfig, layers,
    handler: "index.handler", memorySize: 512, cpu: 0.5, timeout: 60, diskSize: 512, role };
}

export interface EnsureFunctionArgs {
  beforeCandidateWrite?: (expected: VersionConfig) => Promise<void>;
  /** Run after provider and OSS reads, outside write reconciliation. */
  prepareWrite?: (variables: Record<string, string>) => Promise<void>;
  expectedFunction?: { id: string | null; account: string; region: string; log?: string };
  ossObjectName: string;
  ossBucketName?: string;
  archiveEvidence?: ZipArtifact;
  verifiedStagingChecksum?: string;
  physicalArchive?: Pick<ZipArtifact, "versionId" | "size">;
  checkScopedArchive?: (bucket: string, key: string, checksum: string | undefined, artifact?: ZipArtifact) => string | undefined;
  env: Record<string, string>;
  /** The daemon-validated build and start declaration. Required at runtime. */
  declaration?: AppDeployDeclaration;
  /**
   * The image to run, for a `container` app. Already in the registry: the
   * daemon pushed it before finalize was called, so there is no code object
   * for this deploy and `ossObjectName` is not read.
   */
  image?: string;
  verifyDeployment?: boolean;
  verificationSignal?: AbortSignal;
}

/**
 * Log delivery for an app function.
 *
 * `enableRequestMetrics` is what produces the one-row-per-request stream with
 * status code and duration — the half of "logs" that answers whether a request
 * arrived at all, which the app's own output cannot.
 *
 * Delivery does NOT need the function to carry a role: the live function that
 * had logs on before this existed has `role: ""`, and the account's
 * `AliyunServiceRoleForFC` is what writes. So this stays safe on a deployment
 * whose `ROLE_ARN` is empty, which is the documented shape.
 */
function functionLogInput(logs: { project: string; logstore: string } | undefined) {
  if (!logs) return {};
  return {
    logConfig: new $fc.LogConfig({
      project: logs.project,
      logstore: logs.logstore,
      enableRequestMetrics: true,
      enableInstanceMetrics: true,
      // How FC decides where one multi-line log entry ends. `DefaultRegex` is
      // what the console configures; `None` makes every line its own entry and
      // shreds stack traces.
      logBeginRule: "DefaultRegex",
    }),
  };
}

function functionNetworkInput(vpc: AppsFcVpcConfig | undefined) {
  if (!vpc) return { internetAccess: true };
  return {
    internetAccess: true,
    vpcConfig: new $fc.VPCConfig({
      vpcId: vpc.vpcId,
      vSwitchIds: vpc.vSwitchIds,
      securityGroupId: vpc.securityGroupId,
    }),
  };
}

/**
 * The container half of the same question: what starts this app.
 *
 * Nothing about the process is named here — the image's own `ENTRYPOINT` and
 * `CMD` are its start command, which is the whole reason an app reaches for a
 * container. What the deployment must state is the port, because FC has to
 * know where to send a request and `EXPOSE` is documentation that nothing
 * reads.
 */
function containerConfig(
  image: string,
  start: AppStartSpec,
  auth: FcOpsConfig["registryAuth"],
) {
  const healthCheckPath = start.healthCheckPath?.trim();
  return new $fc.CustomContainerConfig({
    image: imageForPull(image, auth?.host),
    port: start.port,
    ...(start.command ? { command: start.command } : {}),
    ...(start.args ? { args: start.args } : {}),
    // A private registry that is not ACR is reached with a plain login, which
    // is what `registryConfig` exists for. Read-only where the deployment
    // configured a separate pull user: this credential lives in the function's
    // config, and a writable one there means anyone who can read that config
    // can replace what the app runs.
    ...(auth
      ? {
          registryConfig: new $fc.RegistryConfig({
            authConfig: new $fc.RegistryAuthConfig({
              userName: auth.username,
              password: auth.password,
            }),
            ...(auth.network ? { networkConfig: new $fc.RegistryNetworkConfig(auth.network) } : {}),
            ...(auth.rootCaCertBase64
              ? { certConfig: new $fc.RegistryCertConfig({ insecure: false, rootCaCertBase64: auth.rootCaCertBase64 }) }
              : {}),
          }),
        }
      : {}),
    ...(healthCheckPath
      ? {
          healthCheckConfig: new $fc.CustomHealthCheckConfig({
            httpGetUrl: healthCheckPath,
            // An emulated-build image is big and its first pull is slow, so the
            // check has to allow a real cold start before it calls the instance
            // dead — the defaults are tuned for a code package that is already
            // on the machine.
            initialDelaySeconds: 10,
            periodSeconds: 5,
            timeoutSeconds: 3,
            failureThreshold: 6,
            successThreshold: 1,
          }),
        }
      : {}),
  });
}

/**
 * The create/update fields that differ between a code app and a container app.
 *
 * Split out because both calls need exactly the same answer: `updateFunction`
 * re-sends the whole runtime shape on every deploy (see `updateFunctionCode`),
 * and a container app that only got its image on create would keep running the
 * first image it was ever given.
 */
function runtimeInput(cfg: FcOpsConfig, args: EnsureFunctionArgs, codeLocation: (n: string) => any) {
  const declaration = args.declaration;
  if (!declaration) {
    throw new ApiError(400, "validation_failed", "declaration (build+start) is required");
  }
  if (isContainerKind(declaration.build.kind)) {
    if (!args.image) {
      throw new ApiError(
        400,
        "validation_failed",
        'a "container" app must be finalized with the image the build pushed',
      );
    }
    // No layers and no code: the image is both. Sending either alongside
    // `customContainerConfig` is how a function ends up with a Node layer
    // mounted into someone's Python image.
    return {
      runtime: "custom-container",
      customContainerConfig: containerConfig(args.image, declaration.start, cfg.registryAuth),
    };
  }
  const healthCheckPath = declaration.start.healthCheckPath?.trim();
  return {
    runtime: declaration.start.fcRuntime,
    layers: resolveLayers(cfg.region, declaration.build.kind, declaration.start.layers),
    customRuntimeConfig: new $fc.CustomRuntimeConfig({
      command: declaration.start.command,
      args: declaration.start.args ?? [],
      port: declaration.start.port,
      ...(healthCheckPath
        ? {
            healthCheckConfig: new $fc.CustomHealthCheckConfig({
              httpGetUrl: healthCheckPath,
              initialDelaySeconds: 10,
              periodSeconds: 5,
              timeoutSeconds: 3,
              failureThreshold: 6,
              successThreshold: 1,
            }),
          }
        : {}),
    }),
    code: codeLocation(args.ossObjectName),
  };
}

function isNotFound(e: any): boolean {
  return e?.statusCode === 404 || e?.code === "FunctionNotFound" || e?.data?.Code === "FunctionNotFound";
}
// Only function writes get longer SDK timeouts. The HTTP transport can still
// report ConnectTimeout before readTimeout elapses, so reconcile ambiguous
// writes with up to four reads at the defaults and 3.5 s of backoff.
export const FUNCTION_WRITE_RUNTIME = { connectTimeout: 15_000, readTimeout: 90_000, autoretry: false, maxAttempts: 1 };
export const VERIFICATION_READ_RUNTIME = { connectTimeout: 4_000, readTimeout: 8_000, autoretry: false, maxAttempts: 1 };
// FC can take ~13s to report no triggers before first attach or after deletion.
// Keep a single attempt within the uninstall queue's 20s step.
export const EMPTY_TRIGGER_LIST_RUNTIME = new RuntimeOptions({
  ...VERIFICATION_READ_RUNTIME, connectTimeout: 18_000, readTimeout: 18_000,
});

const DEPLOY_MARKER = "TEAMCLU_DEPLOY_MARKER";
const MAX_ARCHIVE_CHECKSUM = (1n << 64n) - 1n;
type ArchiveWriteEvidence = { functionId: string; checksum: string; allowNullStatus: boolean };

function validFunctionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function validArchiveChecksum(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,20}$/.test(value) && BigInt(value) <= MAX_ARCHIVE_CHECKSUM;
}

class FunctionReadbackTimeoutError extends Error {
  readonly code = "FunctionReadbackTimeout";

  constructor() {
    super("Function deployment readback timed out");
  }
}

export async function functionExistsInGroup(
  resourceGroupId: string, functionName: string,
  list: (request: $fc.ListFunctionsRequest) => Promise<$fc.ListFunctionsResponse>,
): Promise<boolean> {
  // A group-scoped caller gets 403 from GetFunction until the function
  // exists in its group. ListFunctions can check the group explicitly.
  const request = new $fc.ListFunctionsRequest({
    resourceGroupId, functionName, limit: 1,
  });
  const { body } = await list(request);
  // An incomplete or unexpected result cannot prove vacancy.
  if (!Array.isArray(body?.functions) || body.nextToken || body.functions.length > 1 ||
      (body.functions.length === 1 && body.functions[0]?.functionName !== functionName)) {
    throw new Error("FC function list response is invalid");
  }
  return body.functions.length === 1;
}

async function verificationCall<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  if (!signal) return call();
  if (signal.aborted) throw new FunctionReadbackTimeoutError();
  let onAbort: () => void = () => {};
  const cancellation = new Promise<never>((_, reject) => {
    onAbort = () => reject(new FunctionReadbackTimeoutError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const pending = Promise.resolve().then(() => {
      if (signal.aborted) throw new FunctionReadbackTimeoutError();
      return call();
    });
    const response = await Promise.race([pending, cancellation]);
    if (signal.aborted) throw new FunctionReadbackTimeoutError();
    return response;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function waitForVerificationRetry(ms: number, signal?: AbortSignal) {
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (signal?.aborted) throw new FunctionReadbackTimeoutError();
    throw error;
  }
}

export function getFunctionForVerification(client: any, functionName: string, signal?: AbortSignal, qualifier?: string): Promise<any> {
  if (qualifier !== undefined && !/^[1-9][0-9]{0,19}$/.test(qualifier)) throw Error('Invalid FC version');
  const request = new $fc.GetFunctionRequest({ qualifier });
  return verificationCall(signal, () => signal
    ? client.getFunctionWithOptions(functionName, request, {}, VERIFICATION_READ_RUNTIME)
    : client.getFunction(functionName, request));
}

async function readDeploymentProvider<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    if (signal?.aborted) throw new FunctionReadbackTimeoutError();
    // The write already completed or was reconciled. An unavailable read
    // cannot distinguish a successful deployment from a failed update.
    throw Object.assign(new Error("Function deployment readback unavailable"), { code: "FunctionReadbackUnavailable" });
  }
}

function acknowledgedArchiveWrite(functionName: string, expected: any, response: any): ArchiveWriteEvidence | undefined {
  const written = response?.body;
  if (!expected.code || expected.customContainerConfig || !written) return;
  const writtenMarker = written.environmentVariables?.[DEPLOY_MARKER];
  if ((written.functionName != null && written.functionName !== functionName) ||
      (writtenMarker != null && writtenMarker !== expected.environmentVariables[DEPLOY_MARKER])) {
    throw new Error("Function deployment write acknowledgement mismatch");
  }
  if (written.state === "Failed" || written.lastUpdateStatus === "Failed") {
    throw new Error("Function deployment write acknowledgement failed");
  }
  if (written.codeChecksum != null && written.codeChecksum !== expected.code.checksum) {
    throw new Error("Function deployment write acknowledgement checksum mismatch");
  }
  if (validFunctionId(written.functionId) && validArchiveChecksum(written.codeChecksum)) {
    return {
      functionId: written.functionId,
      checksum: written.codeChecksum,
      allowNullStatus: deploymentStatusMatches(written, true),
    };
  }
}

function deploymentVerifier(
  client: any,
  functionName: string,
  expected: any,
  response: any,
  signal?: AbortSignal,
): FunctionDeployVerifier {
  const marker = expected.environmentVariables[DEPLOY_MARKER];
  const archive = acknowledgedArchiveWrite(functionName, expected, response);
  const digest = /@sha256:([a-f0-9]{64})$/i.exec(expected.customContainerConfig?.image ?? "")?.[1]?.toLowerCase();
  return async wait => {
    const deadline = Date.now() + (wait ? 120_000 : 0);
    for (;;) {
      const current = await readDeploymentProvider(signal, async () =>
        (await getFunctionForVerification(client, functionName, signal))?.body);
      const currentEnv = current?.environmentVariables;
      const noSurplusStageOneEnv = Object.keys(currentEnv ?? {}).every(key =>
        !isInternalApiVariable(key) || Object.hasOwn(expected.environmentVariables, key));
      // Nullable ZIP status fields are admissible only for an acknowledged
      // write with the same provider identity and archive in both readbacks.
      const matchesArchiveWrite = archive !== undefined && current?.functionId === archive.functionId &&
        current?.codeChecksum === archive.checksum;
      if (noSurplusStageOneEnv && (!archive || matchesArchiveWrite) &&
          functionMatchesWrite(current, expected, functionName, matchesArchiveWrite && archive.allowNullStatus)) {
        const functionId = current.functionId;
        const artifactIdentity = digest ?? current.codeChecksum;
        if (validFunctionId(functionId) && (digest || validArchiveChecksum(artifactIdentity))) {
          if (signal?.aborted) throw new FunctionReadbackTimeoutError();
          return { functionId, deployMarker: marker, artifactKind: digest ? "image-sha256" : "fc-zip-checksum", artifactIdentity };
        }
      }
      // Once FC explicitly reports this write as settled, its exact config
      // and artifact identity must match. Older observations can propagate.
      if (current?.environmentVariables?.[DEPLOY_MARKER] === marker &&
        (current.state === "Failed" || current.lastUpdateStatus === "Failed" ||
          (current.state === "Active" && current.lastUpdateStatus === "Successful"))) {
        throw new Error("Function deployment readback mismatch");
      }
      if (!wait) throw new Error("Function deployment readback mismatch");
      if (Date.now() >= deadline) throw new FunctionReadbackTimeoutError();
      await waitForVerificationRetry(Math.min(2_000, deadline - Date.now()), signal);
    }
  };
}

const RECONCILE_DELAYS_MS = [0, 500, 1_000, 2_000];

// Only the direct response to a single FC write can establish rejection.
// FC SDK ClientError carries HTTP status on the exception and the service code in data.
function checkWriteRejection(error: unknown, operation: "create" | "update" | undefined, pinnedChecksum?: string): void {
  if (!(error instanceof Error) || error.name !== "ClientError") return;
  const { statusCode, code, data } = error as { statusCode?: unknown; code?: unknown; data?: Record<string, unknown> };
  if (!data || (data.statusCode !== undefined && data.statusCode !== statusCode) ||
      (data.Code ?? data.code) !== code ||
      (data.code !== undefined && data.code !== code)) return;
  const invalid = statusCode === 400 && code === "InvalidArgument";
  if (invalid && pinnedChecksum !== undefined) {
    // Match the service payload, never the wrapped SDK exception text. The
    // rejected checksum must be the one we sent, including all 64 bits.
    const message = data.Message ?? data.message;
    if (typeof message !== "string" || (data.message !== undefined && message !== data.message)) return;
    const match = /^The code checksum '([0-9]{1,20})' calculated by server does not match client provided checksum '([0-9]{1,20})'$/.exec(message);
    if (match && validArchiveChecksum(match[1]) && match[2] === pinnedChecksum &&
        BigInt(match[1]) !== BigInt(pinnedChecksum)) throw new FunctionArchiveRejectedError();
    // Never downgrade an uncorrelated checksum rejection to a generic
    // invalid parameter. Other parameter errors also occur on pinned ZIPs.
    if (/checksum/i.test(message)) return;
  }
  if (operation && (invalid || (statusCode === 403 && code === "AccessDenied"))) {
    throw new FunctionWriteRejectedError(operation);
  }
}

export function ambiguousWriteFailure(error: any): boolean {
  if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500) return false;
  return /timeout|timedout|econnreset|econnaborted/i.test(
    `${String(error?.code ?? "")} ${String(error?.name ?? "")} ${String(error?.message ?? "")}`,
  );
}

function containsExpected(observed: any, expected: any): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(observed) && observed.length === expected.length
      && expected.every((value, index) => containsExpected(observed[index], value));
  }
  if (expected && typeof expected === "object") {
    return observed && typeof observed === "object"
      && Object.entries(expected).every(([key, value]) => value === undefined || containsExpected(observed[key], value));
  }
  return observed === expected;
}

function deploymentStatusMatches(observed: any, allowNullStatus: boolean): boolean {
  return (observed.state === "Active" || (allowNullStatus && observed.state == null)) &&
    (observed.lastUpdateStatus === "Successful" || (allowNullStatus && observed.lastUpdateStatus == null));
}

export function functionMatchesWrite(observed: any, expected: any, functionName: string, allowNullStatus = false): boolean {
  if (!observed || observed.functionName !== functionName || !deploymentStatusMatches(observed, allowNullStatus)) return false;
  if (!containsExpected(observed.environmentVariables, expected.environmentVariables)
    || observed.environmentVariables?.[DEPLOY_MARKER] !== expected.environmentVariables?.[DEPLOY_MARKER]) return false;
  if (expected.code?.checksum !== undefined && observed.codeChecksum !== expected.code.checksum) return false;
  for (const field of ["runtime", "internetAccess", "role", "handler", "memorySize", "cpu", "timeout", "diskSize"] as const) {
    if (expected[field] !== undefined && observed[field] !== expected[field]) return false;
  }
  for (const field of ["vpcConfig", "logConfig", "customRuntimeConfig"] as const) {
    if (expected[field] !== undefined && !containsExpected(observed[field], expected[field])) return false;
  }
  if (expected.layers !== undefined) {
    const observedLayers = observed.layers ?? [];
    if (!Array.isArray(observedLayers) ||
        !containsExpected(observedLayers.map((layer: any) => layer?.arn), expected.layers)) return false;
  }
  if (expected.customContainerConfig) {
    // FC does not echo registry credentials, and its generated model does not
    // expose `args`. The marker establishes this write; compare readback fields.
    const { registryConfig: _secret, args: _unsupported, ...container } = expected.customContainerConfig;
    if (!containsExpected(observed.customContainerConfig, container)) return false;
    const resolved = observed.customContainerConfig?.resolvedImageUri;
    const digest = /@sha256:([a-f0-9]{64})$/i.exec(expected.customContainerConfig.image)?.[1];
    // A mutable tag alone cannot establish which manifest FC actually pulled.
    if (!digest || typeof resolved !== "string"
      || !resolved.toLowerCase().endsWith(`@sha256:${digest.toLowerCase()}`)) return false;
  }
  return true;
}

async function reconcileTimedOutWrite(client: any, functionName: string, expected: any, error: any, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new FunctionReadbackTimeoutError();
  if (!ambiguousWriteFailure(error)) throw error;
  for (const delay of RECONCILE_DELAYS_MS) {
    if (delay) await waitForVerificationRetry(delay, signal);
    try {
      const current = (await getFunctionForVerification(client, functionName, signal))?.body;
      if (functionMatchesWrite(current, expected, functionName)) return;
      if (current?.lastUpdateStatus === "Failed" && current.environmentVariables?.[DEPLOY_MARKER] === expected.environmentVariables?.[DEPLOY_MARKER]) {
        throw Object.assign(new Error("Function Compute reported the attempted function update as failed"), { code: "FunctionUpdateFailed" });
      }
    } catch (readError: any) {
      if (signal?.aborted) throw new FunctionReadbackTimeoutError();
      if (readError?.code === "FunctionUpdateFailed") throw readError;
      // An unavailable or not-yet-created function is an unclear result, not
      // permission to issue the same write again.
    }
  }
  // The lifecycle layer recognizes timeout codes and retains its in-flight
  // fence. Some SDK transports report only a timeout message, so normalize it.
  if (!/timeout|timedout|econnreset/i.test(String(error?.code ?? ""))) {
    throw Object.assign(new Error("Function Compute write timed out with an unconfirmed result"), { code: "FunctionWriteTimeout", cause: error });
  }
  throw error;
}

function isAlreadyExists(e: any): boolean {
  return ["AlreadyExists", "TriggerAlreadyExists", "CustomDomainAlreadyExists", "DomainNameAlreadyExists"].includes(e?.code ?? e?.data?.Code);
}

async function retryOriginPropagation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (e: any) {
      const code = e?.code ?? e?.data?.Code;
      // FC can still reject trigger writes after UpdateFunction returns 200.
      // Allow 7.75s of backoff for this conflict, keeping the existing 1.75s
      // missing-trigger budget. Both share an attempt counter, so mixed errors
      // cannot restart the budget indefinitely.
      const retries = code === "ConcurrentUpdateError" ? 5 : code === "TriggerNotFound" ? 3 : 0;
      if (attempt >= retries) throw e;
      await waitForVerificationRetry(250 * 2 ** attempt, signal);
    }
  }
}

// FC removes the prefix verbatim; include the gateway's separating space.
const ORIGIN_TOKEN_LOOKUP = "header:X-Teamclu-Origin-Authorization:Bearer ";
const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"];
// Codes are provider-defined identifiers. Keep an explicit allowlist rather
// than echoing a string merely because it has an identifier-like shape.
const ORIGIN_PROVIDER_CODES = new Set([
  "AccessDenied", "Forbidden", "Unauthorized", "TriggerNotFound", "CustomDomainNotFound",
  "FunctionNotFound", "TriggerAlreadyExists", "CustomDomainAlreadyExists", "DomainNameAlreadyExists", "ConcurrentUpdateError",
  "InvalidArgument", "InvalidParameter", "InvalidParameterValue", "InvalidParameterType",
  "InvalidAccessKeyId.NotFound", "SignatureDoesNotMatch", "Throttling", "InternalError",
  "InternalServerError", "ServiceUnavailable", "RequestError", "SDK.TimeoutError",
  "SDK.ServerUnreachable", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN",
]);
// FC's SDK responses use a UUID or a 1-<8 hex>-<8 hex>-<12 hex> request ID.
// Other strings are omitted so an arbitrary token cannot become a diagnostic.
const FC_REQUEST_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|1-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{12})$/i;
type OriginProviderDetails = {
  operation: string;
  providerCode: string;
  providerStatusCode: number | null;
  providerRequestId: string | null;
};

class OriginProviderError extends ApiError {
  constructor(readonly operation: string, error?: any, stage = operation) {
    const rawCode = error?.code ?? error?.data?.Code;
    const providerCode = typeof rawCode === "string" && ORIGIN_PROVIDER_CODES.has(rawCode)
      ? rawCode : "ProviderError";
    const rawStatus = error?.statusCode ?? error?.data?.statusCode ?? error?.data?.StatusCode;
    const status = typeof rawStatus === "string" && rawStatus.length === 3 && /^\d{3}$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
    const rawRequestId = error?.data?.RequestId ?? error?.data?.requestId ?? error?.requestId;
    const details: OriginProviderDetails = {
      operation,
      providerCode,
      providerStatusCode: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      providerRequestId: typeof rawRequestId === "string"
        && (rawRequestId.length === 32 || rawRequestId.length === 36)
        && FC_REQUEST_ID_PATTERN.test(rawRequestId) ? rawRequestId : null,
    };
    const attribution = stage === operation ? operation : `${stage}/${operation}`;
    const metadata = [providerCode,
      ...(details.providerStatusCode === null ? [] : [`provider HTTP ${details.providerStatusCode}`]),
      ...(details.providerRequestId === null ? [] : [`requestId ${details.providerRequestId}`])];
    // Only this projection crosses the API/log boundary. SDK messages, request
    // objects, headers and causes can contain submitted JWT keys or credentials.
    super(503, "origin_security_unavailable",
      `origin security unavailable: ${attribution} (${metadata.join("; ")})`, { details });
  }
}

class OriginWriteOutcomeUnknownError extends ApiError {
  readonly providerOutcomeUnknown = true;

  constructor() {
    super(503, "stage_one_deploy_outcome_unknown", "Function origin update could not be confirmed");
  }
}

async function writeOrigin<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  try {
    return await verificationCall(signal, call);
  } catch (error: any) {
    // A failed transport can outlive the request, even before the scoped
    // deadline. Preserve the deployment fence instead of reissuing a write.
    if (signal && !(error instanceof FunctionReadbackTimeoutError) &&
        (ambiguousWriteFailure(error) || [408, 502, 503, 504].includes(Number(error?.statusCode)))) {
      throw new OriginWriteOutcomeUnknownError();
    }
    throw error;
  }
}

async function originCall<T>(operation: string, call: () => Promise<T>, currentOperation?: () => string): Promise<T> {
  try { return await call(); } catch (error) {
    if (error instanceof OriginSecurityDrift || error instanceof FunctionReadbackTimeoutError ||
        error instanceof OriginWriteOutcomeUnknownError) throw error;
    const failure = new OriginProviderError(currentOperation?.() ?? operation, error, operation);
    console.error("[apps-fc] origin operation failed", failure.details);
    throw failure;
  }
}
function jsonObject(value: unknown): any {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
function jwtInfo(config: OriginAuthConfig, target: OriginTarget) {
  // FC rejects omitted/empty mappings in the deployed region. Forward only
  // the signed key version into an isolated metadata header, never identity.
  return { jwks: originJwks(config, target.appId, target.originEnvironmentId), tokenLookup: ORIGIN_TOKEN_LOOKUP, claimPassBy: ORIGIN_VERSION_CLAIM_MAPPING };
}
function jwtDrift(authType: unknown, raw: unknown, config: OriginAuthConfig, target: OriginTarget): string[] {
  const fields: string[] = [];
  if (authType !== "jwt") fields.push("authConfig.authType");
  const info = jsonObject(raw);
  if (!info) return [...fields, "authConfig.authInfo"];
  // Header names are case insensitive. Prefix, source count and source type are not.
  const lookup = typeof info.tokenLookup === "string" ? info.tokenLookup.split(":") : [];
  if (lookup.length !== 3 || lookup[0] !== "header" || lookup[1].toLowerCase() !== "x-teamclu-origin-authorization" || lookup[2] !== "Bearer ") fields.push("authConfig.TokenLookup");
  const mapping = typeof info.claimPassBy === "string" ? info.claimPassBy.split(":") : [];
  if (mapping.length !== 3 || mapping[0] !== "header" || mapping[1] !== "version" || mapping[2].toLowerCase() !== ORIGIN_VERSION_HEADER.toLowerCase()) fields.push("authConfig.ClaimPassBy");
  const keys = jsonObject(info.jwks)?.keys;
  const normalize = (items: any[]) => items.map(key => {
    if (!jsonObject(key)) return "invalid";
    return JSON.stringify([key.kty, key.alg, key.use, key.kid, key.k]);
  }).sort();
  if (!Array.isArray(keys) || JSON.stringify(normalize(keys)) !== JSON.stringify(normalize(originJwks(config, target.appId, target.originEnvironmentId).keys))) fields.push("authConfig.JWKS");
  return fields;
}
const INTERNAL_WHITE_LIST = ["/internal/api/*"];
function triggerExemption(auth: any): boolean {
  if (!auth || Object.keys(auth).some(key => key.toLowerCase() === "whitelist" && key !== "WhiteList")) {
    throw driftError(["authConfig.WhiteList"]);
  }
  if (!Object.hasOwn(auth, "WhiteList") || isDeepStrictEqual(auth.WhiteList, [])) return false;
  if (!isDeepStrictEqual(auth.WhiteList, INTERNAL_WHITE_LIST)) throw driftError(["authConfig.WhiteList"]);
  return true;
}

function domainDrift(domain: any, functionName: string, config: OriginAuthConfig, target: OriginTarget, alias = false): string[] {
  const fields: string[] = [];
  if (domain?.protocol !== "HTTP") fields.push("protocol");
  const routes = domain?.routeConfig?.routes;
  if (!Array.isArray(routes) || !routes.length || routes.some((route: any) => route?.functionName !== functionName || (!alias && (route.path !== "/*" || (route.qualifier ?? "LATEST") !== "LATEST"))) || (!alias && routes.length !== 1)) fields.push("routeConfig");
  fields.push(...jwtDrift(domain?.authConfig?.authType, domain?.authConfig?.authInfo, config, target));
  return fields;
}
function requireOriginConfig(cfg: FcOpsConfig): OriginAuthConfig {
  if (!cfg.originAuth) throw new Error("FC origin configuration missing: originAuth");
  return cfg.originAuth;
}
function assertOriginTarget(config: OriginAuthConfig, domainName: string, target: OriginTarget) {
  const host = target && appManagedOriginHost(target, { APPS_FC_ROUTE_DOMAIN: config.routeDomain });
  if (!host || domainName !== host) throw new Error("FC origin configuration mismatch: domainName");
  originJwks(config, target.appId, target.originEnvironmentId);
}
class OriginSecurityDrift extends Error {
  internetUrlDisabled: boolean | null = null;
}
function driftError(fields: string[]): OriginSecurityDrift {
  return new OriginSecurityDrift(`FC origin security drift: ${[...new Set(fields)].join(", ")}`);
}

/**
 * Where a GetFunction body says the function is. `state` is absent on old
 * functions and some API versions; absent means nothing to wait for, which is
 * how every deploy behaved before.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function functionReadiness(body: any): Exclude<FunctionReadiness, { status: "timeout" }> {
  const state = typeof body?.state === "string" ? body.state : undefined;
  const update = typeof body?.lastUpdateStatus === "string" ? body.lastUpdateStatus : undefined;
  const reason = (r: unknown, code: unknown) =>
    [code, r].filter(v => typeof v === "string" && v.trim()).join(": ") || undefined;
  if (state === "Failed") {
    return { status: "failed", reason: reason(body.stateReason, body.stateReasonCode) ?? "state Failed" };
  }
  if (update === "Failed") {
    return {
      status: "failed",
      reason: reason(body.lastUpdateStatusReason, body.lastUpdateStatusReasonCode) ?? "last update Failed",
    };
  }
  if (state === "Pending") return { status: "pending", reason: reason(body.stateReason, body.stateReasonCode) };
  if (update === "InProgress") {
    return { status: "pending", reason: reason(body.lastUpdateStatusReason, body.lastUpdateStatusReasonCode) };
  }
  return { status: "ready" };
}

declare module "../provider.js" {
  interface ComputeOps {
    stableEntry?(origin: OriginTarget): StableEntry;
  }
}

// A partial UpdateFunction proof cannot authorize pinning an existing site.
// Compare every effective VersionConfig field, including absence. SDK inputs
// and responses use different prototypes and layer readback adds size metadata.
// FC serializes unused mounts as configuration objects with explicit empty lists.
function noMounts(config: { mountPoints?: unknown } | null | undefined) {
  return config == null || (Array.isArray(config.mountPoints) && config.mountPoints.length === 0);
}

export function supportedEntryFunction(fn: $fc.Function): boolean {
  if (fn.customContainerConfig || fn.customDNS || fn.instanceLifecycleConfig || fn.gpuConfig ||
      !noMounts(fn.nasConfig) || !noMounts(fn.ossMountConfig) || fn.juiceFsConfig || fn.polarFsConfig || fn.microSandboxConfig) return false;
  return deploymentStatusMatches(fn, true) &&
    (fn.layers == null || (Array.isArray(fn.layers) && fn.layers.every(layer => typeof layer?.arn === "string" && layer.arn.trim())));
}

function matchesEntryConfig(fn: $fc.Function, expected: VersionConfig): boolean {
  if (!supportedEntryFunction(fn)) return false;
  const observed = normalizedVersionConfig({ ...fn, layers: fn.layers?.map(layer => layer.arn) });
  return isDeepStrictEqual(observed, normalizedVersionConfig(expected));
}

function stableEntry(client: FcClientInstance, cfg: FcOpsConfig, origin: OriginTarget): StableEntry {
  const auth = requireOriginConfig(cfg);
  const jwt = jwtInfo(auth, origin);
  const triggerConfig = JSON.stringify({
    authType: "jwt", disableURLInternet: true, methods: HTTP_METHODS,
    authConfig: { JWKS: jwt.jwks, TokenLookup: jwt.tokenLookup, ClaimPassBy: jwt.claimPassBy },
  });
  function check(ok: unknown): asserts ok {
    if (!ok) throw Error("fc_entry_unverified");
  }
  async function guarded<T>(write: boolean, action: () => Promise<T>): Promise<T> {
    try { return await action(); } catch { throw Error(write ? "fc_entry_write_unknown" : "fc_entry_unverified"); }
  }
  const read = new RuntimeOptions(VERIFICATION_READ_RUNTIME);
  const write = new RuntimeOptions(FUNCTION_WRITE_RUNTIME);
  async function identity(t: FcTarget, qualifier?: string) {
    check(t.region === cfg.region && t.appId === origin.appId && validFunctionId(t.functionId) &&
      (!origin.originEnvironmentId || origin.originEnvironmentId === t.environmentId) &&
      resolveAppFunctionName({ ...origin, fcFunctionName: t.functionName }) === t.functionName);
    const { body } = await client.getFunctionWithOptions(t.functionName, new $fc.GetFunctionRequest({ qualifier }), {}, read);
    const arn = "acs:fc:" + t.region + ":" + t.accountId + ":functions/" + t.functionName;
    check(body?.functionId === t.functionId && body.functionName === t.functionName &&
      (body.functionArn === arn || (qualifier && body.functionArn === arn + "/" + qualifier)));
    return body;
  }
  async function list<B extends { nextToken?: string }, T>(
    fetch: (token?: string) => Promise<{ body?: B }>, rows: (body: B) => T[] | undefined,
  ) {
    let token: string | undefined;
    const seen = new Set<string>(), result: T[] = [];
    do {
      const { body } = await fetch(token);
      check(body);
      const page = rows(body);
      check(Array.isArray(page));
      result.push(...page);
      token = body.nextToken;
      if (token != null) {
        check(typeof token === "string" && !seen.has(token));
        seen.add(token);
      }
    } while (token);
    return result;
  }

  return {
    inspect: t => guarded(false, async () => {
      const { functionArn } = await identity(t);
      const name = t.functionName;
      const domains = await list(nextToken => client.listCustomDomainsWithOptions(
        new $fc.ListCustomDomainsRequest({ limit: 1, nextToken }), {}, read), body => body.customDomains);
      for (const d of domains) {
        const routes = d.routeConfig?.routes;
        check(d.domainName && Array.isArray(routes) && routes.every(r => r.functionName && r.functionName !== name));
      }
      const configs = await list(nextToken => client.listScalingConfigsWithOptions(
        new $fc.ListScalingConfigsRequest({ functionName: name, nextToken }), {}, read), body => body.scalingConfigs);
      const capacity = new Map<string, number>();
      for (const c of configs) {
        const qualifier = c.functionArn === functionArn + "/stable" ? "stable" : "LATEST";
        check(c.functionArn === functionArn + "/" + qualifier && !capacity.has(qualifier) &&
          (c.minInstances === 0 || c.minInstances === 1) && !c.currentError && !c.enableMixMode &&
          c.enableOnDemandScaling !== false && !c.residentPoolId && !c.requestDispatchPolicy &&
          !c.scheduledPolicies?.length && !c.horizontalScalingPolicies?.length);
        capacity.set(qualifier, c.minInstances);
      }
      const limits = { latest: capacity.get("LATEST") ?? 0, stable: capacity.get("stable") ?? null };
      const triggers = await list(nextToken => client.listTriggersWithOptions(name,
        new $fc.ListTriggersRequest({ limit: 1, nextToken }), {}, EMPTY_TRIGGER_LIST_RUNTIME), body => body.triggers);
      if (!triggers.length) return { ...limits, trigger: null };
      check(triggers.length === 1 && triggers[0].triggerName === "http" && triggers[0].triggerType === "http");
      const { body } = await client.getTriggerWithOptions(name, "http", {}, read);
      const qualifier = body?.qualifier ?? "LATEST";
      check((body?.status == null || ["Enable", "Enabled"].includes(body.status)) &&
        body?.triggerName === "http" && body.triggerType === "http" && validFunctionId(body.triggerId) &&
        (!body.targetArn || body.targetArn === functionArn) &&
        (qualifier === "stable" || qualifier === "LATEST") &&
        (!triggers[0].triggerId || triggers[0].triggerId === body.triggerId) &&
        (triggers[0].qualifier ?? "LATEST") === qualifier);
      const endpoint = privateFcTriggerUrl(body.httpTrigger?.urlIntranet, cfg.region);
      const actual = jsonObject(body.triggerConfig), info = jsonObject(actual?.authConfig);
      check(endpoint && !triggerExemption(info) && actual?.disableURLInternet === true && Array.isArray(actual.methods) &&
        isDeepStrictEqual([...actual.methods].sort(), [...HTTP_METHODS].sort()) &&
        !jwtDrift(actual.authType, info && {
          jwks: info.JWKS, tokenLookup: info.TokenLookup, claimPassBy: info.ClaimPassBy,
        }, auth, origin).length);
      // Never persist the symmetric JWKS or the raw trigger configuration.
      const policyDigest = createHash("sha256").update(triggerConfig).digest("hex");
      return { ...limits, trigger: { endpoint, triggerId: body.triggerId, qualifier, policyDigest } };
    }),
    verify: (plan, version) => guarded(false, async () => {
      const fn = await identity(plan.target, version);
      check(validArchiveChecksum(plan.checksum) && fn.codeChecksum === plan.checksum &&
        matchesEntryConfig(fn, plan.config));
    }),
    scale: (t, minInstances) => guarded(true, async () => {
      await identity(t);
      await client.putScalingConfigWithOptions(t.functionName, new $fc.PutScalingConfigRequest({
        qualifier: "stable", body: new $fc.PutScalingConfigInput({ minInstances }),
      }), {}, write);
    }),
    attach: (t, create) => guarded(true, async () => {
      await identity(t);
      if (create) {
        const body = new $fc.CreateTriggerInput({ triggerName: "http", triggerType: "http", qualifier: "stable", triggerConfig });
        await client.createTriggerWithOptions(t.functionName, new $fc.CreateTriggerRequest({ body }), {}, write);
      } else {
        const body = new $fc.UpdateTriggerInput({ qualifier: "stable" });
        await client.updateTriggerWithOptions(t.functionName, "http", new $fc.UpdateTriggerRequest({ body }), {}, write);
      }
    }),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeFcOps(client: any, cfg: FcOpsConfig) {
  async function verifyManaged(name: string, origin?: OriginTarget) {
    const e = cfg.fcEntry;
    if (e?.mode !== "stable" || e.ref.target.functionName !== name ||
        (origin && !isDeepStrictEqual(origin, e.origin))) throw driftError(["fcEntry"]);
    const observed = await stableEntry(client, cfg, e.origin).inspect(e.ref.target);
    const t = observed.trigger;
    if (t?.qualifier !== "stable" || t.endpoint !== e.endpoint || t.triggerId !== e.triggerId ||
        (observed.stable ?? 0) !== e.minInstances) throw driftError(["fcEntry"]);
    const { makeFcVersions } = await import("./versions.js");
    const alias = await makeFcVersions(client, e.ref.target).readStable(e.ref.target);
    if (alias?.primary !== e.ref.versionId || alias.weighted.length) throw driftError(["stable"]);
    return e;
  }

  async function codeLocation(args: EnsureFunctionArgs, signal?: AbortSignal) {
    const bucket = cfg.bucket;
    const pinned = args.archiveEvidence?.crc64 ?? args.verifiedStagingChecksum;
    if ((args.ossBucketName !== undefined || args.archiveEvidence !== undefined || args.ossObjectName?.startsWith("app-releases/")) &&
        (!args.verifyDeployment || !args.declaration || isContainerKind(args.declaration.build.kind) ||
          args.ossBucketName !== bucket || !validArchiveSource(bucket, args.ossObjectName, args.archiveEvidence))) {
      throw new FunctionArchiveRejectedError();
    }
    let checksum: string | undefined;
    if ((args.verifyDeployment || pinned !== undefined) && args.declaration && !isContainerKind(args.declaration.build.kind)) {
      try {
        checksum = await verificationCall(signal, async () => cfg.readArchiveChecksum?.(args.ossObjectName, signal, bucket, args.physicalArchive));
      } catch {
        if (signal?.aborted) throw new FunctionReadbackTimeoutError();
      }
      if (args.checkScopedArchive) checksum = args.checkScopedArchive(bucket, args.ossObjectName, checksum, args.archiveEvidence);
      if (!validArchiveChecksum(checksum) || (pinned !== undefined && checksum !== pinned)) {
        throw new FunctionArchiveRejectedError();
      }
      // HEAD detects drift early. FC must enforce the original checksum if
      // the object changes again between this read and the actual write.
      checksum = pinned ?? checksum;
    }
    return (ossObjectName: string) => new $fc.InputCodeLocation({
      ossBucketName: bucket, ossObjectName, ...(checksum !== undefined ? { checksum } : {}),
    });
  }
  async function functionExists(functionName: string, signal?: AbortSignal, legacy404 = false): Promise<boolean> {
    if (cfg.resourceGroupId) {
      return functionExistsInGroup(cfg.resourceGroupId, functionName, request =>
        verificationCall(signal, () => signal
          ? client.listFunctionsWithOptions(request, {}, VERIFICATION_READ_RUNTIME)
          : client.listFunctions(request)));
    }
    try {
      await getFunctionForVerification(client, functionName, signal);
      return true;
    } catch (error) {
      if (signal?.aborted) throw new FunctionReadbackTimeoutError();
      // Older unscoped publish adapters also report bare HTTP 404. A2 requires explicit absence.
      if (legacy404 && isNotFound(error)) return false;
      if (error?.code === "FunctionNotFound" || error?.data?.Code === "FunctionNotFound") return false;
      throw error;
    }
  }
  async function writeHttpTrigger<T>(
    stage: string, functionName: string, triggerConfig: string, verify: (exempt: boolean) => Promise<T>, signal?: AbortSignal,
    preserveExemption = false,
  ): Promise<T> {
    if (cfg.fcEntry) throw driftError(["fcEntry"]);
    let operation = "createTrigger";
    return originCall(stage, () => retryOriginPropagation(async () => {
      operation = "createTrigger";
      let exempt = false;
      let desired = triggerConfig;
      try {
        await writeOrigin(signal, () => client.createTrigger(functionName, new $fc.CreateTriggerRequest({
          body: new $fc.CreateTriggerInput({ triggerName: "http", triggerType: "http", triggerConfig }),
        })));
      } catch (e) {
        if (!isAlreadyExists(e)) throw e;
        if (preserveExemption) {
          // The controller owns exemptions. A normal redeploy must neither
          // create one nor overwrite a previously verified exception.
          operation = "getTrigger";
          const existing: any = await verificationCall(signal, () => client.getTrigger(functionName, "http"));
          const current = jsonObject(existing?.body?.triggerConfig);
          if (!current) throw driftError(["getTrigger"]);
          if (current.authConfig != null && triggerExemption(jsonObject(current.authConfig))) {
            // Keep the exception only. Rotate JWKS from the trusted keyring.
            const next = JSON.parse(triggerConfig);
            next.authConfig.WhiteList = INTERNAL_WHITE_LIST;
            desired = JSON.stringify(next);
            exempt = true;
          }
        }
        operation = "updateTrigger";
        await writeOrigin(signal, () => client.updateTrigger(functionName, "http",
          new $fc.UpdateTriggerRequest({ body: new $fc.UpdateTriggerInput({ triggerConfig: desired }) })));
      }
      operation = "getTrigger";
      return verify(exempt);
    }, signal), () => operation);
  }

  async function readPrivateTrigger(functionName: string, target: OriginTarget, signal?: AbortSignal, bounded = false, expectedExemption?: boolean): Promise<string> {
    const config = requireOriginConfig(cfg);
    resolveAppFunctionName({ ...target, fcFunctionName: functionName });
    const trigger: any = await verificationCall(signal, () => bounded
      ? client.getTriggerWithOptions(functionName, "http", {}, VERIFICATION_READ_RUNTIME)
      : client.getTrigger(functionName, "http"));
    const { endpoint, exempt } = inspectPrivateTrigger(trigger?.body, config, target);
    if (expectedExemption !== undefined && exempt !== expectedExemption) throw driftError(["authConfig.WhiteList"]);
    return endpoint;
  }

  function inspectPrivateTrigger(body: any, config: OriginAuthConfig, target: OriginTarget) {
    const actual = jsonObject(body?.triggerConfig);
    const auth = jsonObject(actual?.authConfig);
    const fields = jwtDrift(actual?.authType, auth && {
      jwks: auth.JWKS, tokenLookup: auth.TokenLookup, claimPassBy: auth.ClaimPassBy,
    }, config, target);
    if (actual?.disableURLInternet !== true) fields.push("disableURLInternet");
    const endpoint = privateFcTriggerUrl(body?.httpTrigger?.urlIntranet, cfg.region);
    if (!endpoint) fields.push("originEndpoint");
    if (fields.length || !endpoint) {
      const error = driftError(fields);
      if (typeof actual?.disableURLInternet === "boolean") error.internetUrlDisabled = actual.disableURLInternet;
      throw error;
    }
    const exempt = triggerExemption(auth);
    if (exempt && (!Array.isArray(actual.methods) ||
        !isDeepStrictEqual([...actual.methods].sort(), [...HTTP_METHODS].sort()))) throw driftError(["getTrigger"]);
    return { endpoint, actual, auth, exempt };
  }

  async function verifyExtraEntrypoints(
    functionName: string,
    allowCustomDomain: (domain: string) => Promise<boolean>,
    drift?: string[],
    signal?: AbortSignal,
    bounded = false,
    expectedTriggerId?: string,
  ): Promise<void> {
    const fields = drift ?? [];
    // Lists are account scoped: scan every page, match routes, and never mutate aliases.
    async function pages(operation: string, field: string, request: (token?: string) => Promise<any>, visit: (item: any) => Promise<void>) {
      let token: string | undefined;
      const seen = new Set<string>();
      do {
        const response = await originCall(operation, () => verificationCall(signal, () => request(token)));
        const items = response?.body?.[field], next = response?.body?.nextToken;
        if (!Array.isArray(items) || (next !== undefined && next !== null && typeof next !== "string")) throw new OriginProviderError(operation);
        for (const item of items) await visit(item);
        token = next || undefined;
        if (token && seen.has(token)) throw new OriginProviderError(operation);
        if (token) seen.add(token);
      } while (token);
    }
    // Temporary workaround for cn-shenzhen signed list timeouts with limit > 1.
    // Keep full nextToken traversal; see docs/testing/2026-10-05-fc-list-timeout.md.
    let matched = false;
    await pages("listTriggers", "triggers", token => {
      const request = new $fc.ListTriggersRequest({ limit: 1, nextToken: token });
      return bounded ? client.listTriggersWithOptions(functionName, request, {}, VERIFICATION_READ_RUNTIME)
        : client.listTriggers(functionName, request);
    }, async item => {
      if (!item || typeof item.triggerType !== "string" || typeof item.triggerName !== "string") throw new OriginProviderError("listTriggers");
      if (item.triggerType !== "http") return;
      if (item.triggerName === "http") {
        if (expectedTriggerId && (matched || item.triggerId !== expectedTriggerId ||
            (item.qualifier ?? "LATEST") !== "LATEST")) throw driftError(["listTriggers"]);
        matched = true;
        return;
      }
      // The normal deploy owns only the standard HTTP trigger; every extra
      // HTTP entrypoint is drift, even when it appears independently protected.
      fields.push("extraHttpTriggers");
    });
    if (expectedTriggerId && !matched) throw driftError(["listTriggers"]);
    await pages("listCustomDomains", "customDomains", token => {
      const request = new $fc.ListCustomDomainsRequest({ limit: 1, nextToken: token });
      return bounded ? client.listCustomDomainsWithOptions(request, {}, VERIFICATION_READ_RUNTIME)
        : client.listCustomDomains(request);
    }, async item => {
      const routes = item?.routeConfig?.routes;
      if (typeof item?.domainName !== "string" || !Array.isArray(routes) || routes.some((route: any) => typeof route?.functionName !== "string")) throw new OriginProviderError("listCustomDomains");
      if (!routes.some((route: any) => route.functionName === functionName)) return;
      if (!await allowCustomDomain(item.domainName)) fields.push("customDomainAliases");
    });
    if (!drift && fields.length) throw driftError(fields);
  }

  const ops = {
    stableEntry: (origin: OriginTarget) => stableEntry(client, cfg, origin),
    functionExists,
    async ensureFunction(functionName: string, args: EnsureFunctionArgs): Promise<void | FunctionDeployVerifier> {
      if (cfg.fcEntry) await verifyManaged(functionName);
      const tagEnvironment = cfg.tagEnvironment;
      const signal = args.verifyDeployment ? args.verificationSignal : undefined;
      const exists = await functionExists(functionName, signal, true);
      const expected = args.expectedFunction;
      if (expected) {
        if (exists !== !!expected.id) throw new ApiError(409, "function_binding_conflict", "FC ownership changed");
        if (exists) {
          const body = (await getFunctionForVerification(client, functionName, signal))?.body;
          if (body?.functionId !== expected.id || body.functionName !== functionName ||
              body.functionArn !== "acs:fc:" + expected.region + ":" + expected.account + ":functions/" + functionName) {
            throw new ApiError(409, "function_binding_conflict", "FC ownership changed");
          }
        }
      }
      if (!exists) {
        const archiveLocation = await codeLocation(args, signal);
        const body = new $fc.CreateFunctionInput({
          environmentVariables: { ...args.env, [DEPLOY_MARKER]: randomBytes(16).toString("hex") },
          functionName,
          resourceGroupId: cfg.resourceGroupId,
          handler: "index.handler",
          memorySize: 512, cpu: 0.5, timeout: 60, diskSize: 512,
          role: cfg.role,
          // The daemon zips the contents of the output directory, so the
          // start command is relative to that directory.
          ...runtimeInput(cfg, args, archiveLocation),
          ...functionNetworkInput(cfg.vpc),
          ...functionLogInput(checkedLogDestination(args.expectedFunction?.log, cfg.logs?.())),
          ...(tagEnvironment ? { tags: [new $fc.Tag({ key: "t-env", value: tagEnvironment })] } : {}),
        });
        if (args.beforeCandidateWrite) await args.beforeCandidateWrite(candidateConfig(body, cfg.role));
        if (args.prepareWrite) await args.prepareWrite(body.environmentVariables!);
        let response;
        try {
          response = await verificationCall(signal, () => client.createFunctionWithOptions(
            new $fc.CreateFunctionRequest({ body }), {}, FUNCTION_WRITE_RUNTIME,
          ));
        } catch (error) {
          if (!signal?.aborted) {
            checkWriteRejection(error, expected ? "create" : undefined, args.archiveEvidence && body.code?.checksum);
          }
          await reconcileTimedOutWrite(client, functionName, body, error, signal);
        }
        return args.verifyDeployment ? deploymentVerifier(client, functionName, body, response, signal) : undefined;
      }
      return this.updateFunctionCode(functionName, args);
    },
    async updateFunctionCode(functionName: string, args: EnsureFunctionArgs): Promise<void | FunctionDeployVerifier> {
      if (cfg.fcEntry) await verifyManaged(functionName);
      // The layer and the start command are re-sent on every update, not just
      // at create. Functions created before the Node layer existed boot with
      // `command: ["node"]` against an image that has no node, and a code-only
      // update leaves them broken forever — the redeploy the user reaches for
      // would report success and change nothing about why the page 500s.
      //
      // VPC config is re-sent for the same reason: a function created before
      // APPS_FC_VPC_* was wired would keep an empty vpcConfig through every
      // redeploy and time out against an internal RDS host forever. And the log
      // config for the same reason again — the nine functions deployed before
      // it existed have no logs, and a code-only update would leave them with
      // none no matter how many times their owner redeployed.
      const signal = args.verifyDeployment ? args.verificationSignal : undefined;
      const archiveLocation = await codeLocation(args, signal);
      const body = new $fc.UpdateFunctionInput({
        environmentVariables: { ...args.env, [DEPLOY_MARKER]: randomBytes(16).toString("hex") },
        ...runtimeInput(cfg, args, archiveLocation),
        ...functionNetworkInput(cfg.vpc),
        ...functionLogInput(checkedLogDestination(args.expectedFunction?.log, cfg.logs?.())),
      });
      if (args.beforeCandidateWrite) await args.beforeCandidateWrite(candidateConfig(body, cfg.role));
      if (args.prepareWrite) await args.prepareWrite(body.environmentVariables!);
      let response;
      try {
        response = await verificationCall(signal, () => client.updateFunctionWithOptions(
          functionName, new $fc.UpdateFunctionRequest({ body }), {}, FUNCTION_WRITE_RUNTIME,
        ));
      } catch (error) {
        if (!signal?.aborted) {
          checkWriteRejection(error, args.expectedFunction?.id ? "update" : undefined, args.archiveEvidence && body.code?.checksum);
        }
        await reconcileTimedOutWrite(client, functionName, body, error, signal);
      }
      return args.verifyDeployment ? deploymentVerifier(client, functionName, body, response, signal) : undefined;
    },
    /**
     * Wait until Function Compute can actually serve the function just written.
     *
     * CreateFunction and UpdateFunction return as soon as the change is
     * accepted. A new function then sits in `state: Pending` while FC attaches
     * the VPC and, for a container app, pulls the image; requests meanwhile get
     * `412 PreconditionFailed: function is pending state`. An update runs with
     * `lastUpdateStatus: InProgress` the same way. Marking the app live before
     * that is over shows the operator a live app whose page errors for the
     * first 20 s or so — and one whose image never pulls, live forever.
     *
     * `Failed` is thrown with FC's reason, so the deploy fails with something
     * the operator can act on. Running out of time is not a failure: FC is
     * still working and usually gets there, so the caller goes ahead as it did
     * before this wait existed.
     */
    async waitUntilReady(
      functionName: string,
      opts: { requireReportedState?: boolean; timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
    ): Promise<FunctionReadiness> {
      const timeoutMs = opts.timeoutMs ?? 120_000;
      const intervalMs = opts.intervalMs ?? 2_000;
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
      const now = opts.now ?? Date.now;
      const deadline = now() + timeoutMs;
      for (;;) {
        const body = (await client.getFunction(functionName, new $fc.GetFunctionRequest({})))?.body ?? {};
        const readiness = functionReadiness(body);
        if (readiness.status === "failed") {
          throw new FunctionNotReadyError(functionName, readiness.reason);
        }
        if (readiness.status === "ready") {
          if (opts.requireReportedState && (body.state !== "Active" || body.lastUpdateStatus !== "Successful")) {
            throw new Error("Function readiness unavailable");
          }
          return readiness;
        }
        if (now() + intervalMs > deadline) return { status: "timeout", reason: readiness.reason };
        await sleep(intervalMs);
      }
    },
    /**
     * Converge the function's minimum instance count. Reads first so an
     * unchanged app makes no write. Only legacy sync may mutate LATEST.
     * Managed sync verifies stable and leaves edits to the fenced writer.
     */
    async setMinInstances(functionName: string, minInstances: number, signal?: AbortSignal): Promise<{ changed: boolean }> {
      if (cfg.fcEntry) {
        if ((await verifyManaged(functionName)).minInstances !== minInstances) throw driftError(["minInstances"]);
        return { changed: false };
      }
      let current: number | undefined;
      try {
        const { body }: any = await verificationCall(signal, () =>
          client.getScalingConfig(functionName, new $fc.GetScalingConfigRequest({ qualifier: "LATEST" })));
        current = typeof body?.minInstances === "number" ? body.minInstances : undefined;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      if ((current ?? 0) === minInstances) return { changed: false };
      await verificationCall(signal, () => client.putScalingConfig(functionName, new $fc.PutScalingConfigRequest({
        qualifier: "LATEST",
        body: new $fc.PutScalingConfigInput({ minInstances }),
      })));
      return { changed: true };
    },
    async deleteFunction(functionName: string): Promise<void> {
      try {
        await client.deleteFunction(functionName);
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    },
    async deleteHttpTrigger(functionName: string): Promise<void> {
      try {
        await client.deleteTrigger(functionName, "http");
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    },
    async readHttpTriggerId(functionName: string, signal?: AbortSignal) {
      if (cfg.fcEntry) return (await verifyManaged(functionName)).triggerId;
      const body = (await verificationCall(signal, () => client.getTrigger(functionName, "http")) as any)?.body;
      if (body?.triggerType !== "http" || body.triggerName !== "http" ||
          (body.qualifier && body.qualifier !== "LATEST") ||
          typeof body.triggerId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.triggerId)) throw driftError(["getTrigger"]);
      return body.triggerId;
    },
    async ensureHttpTrigger(functionName: string, signal?: AbortSignal): Promise<{ internetUrlDisabled: true }> {
      requireOriginConfig(cfg);
      return writeHttpTrigger("ensureHttpTrigger", functionName, JSON.stringify({ authType: "anonymous", disableURLInternet: true, methods: HTTP_METHODS }), async () => {
        const trigger: any = await verificationCall(signal, () => client.getTrigger(functionName, "http"));
        if (jsonObject(trigger?.body?.triggerConfig)?.disableURLInternet !== true) throw driftError(["disableURLInternet"]);
        return { internetUrlDisabled: true };
      }, signal);
    },

    async ensurePrivateOrigin(functionName: string, target: OriginTarget, signal?: AbortSignal, originKeyInjected = false): Promise<string> {
      if (cfg.fcEntry) return (await verifyManaged(functionName, target)).endpoint;
      const config = requireOriginConfig(cfg);
      resolveAppFunctionName({ ...target, fcFunctionName: functionName });
      const jwt = jwtInfo(config, target);
      const endpoint = await writeHttpTrigger("ensurePrivateOrigin", functionName, JSON.stringify({
        authType: "jwt",
        disableURLInternet: true,
        methods: HTTP_METHODS,
        authConfig: { JWKS: jwt.jwks, TokenLookup: jwt.tokenLookup, ClaimPassBy: jwt.claimPassBy },
      }), exempt => readPrivateTrigger(functionName, target, signal, false, exempt), signal, originKeyInjected);
      // Hangzhou's private list call can time out while the function has no
      // trigger. Write the JWT-only private trigger first, then audit every
      // entrypoint before publishing the URL.
      await verifyExtraEntrypoints(functionName, async () => false, undefined, signal);
      return endpoint;
    },

    readPrivateOrigin(functionName: string, target: OriginTarget, signal?: AbortSignal) {
      if (cfg.fcEntry) return verifyManaged(functionName, target).then(e => e.endpoint);
      return originCall("getTrigger", () => readPrivateTrigger(functionName, target, signal, signal !== undefined));
    },

    async verifyApigTrigger(
      functionName: string, target: OriginTarget, expected: { endpoint: string; triggerId: string; functionArn: string },
      verifyDeployment: () => Promise<void>, signal: AbortSignal, preflight?: () => Promise<void>,
      current?: () => Promise<boolean>,
    ): Promise<boolean> {
      const config = requireOriginConfig(cfg);
      if (cfg.fcEntry || !validFunctionId(expected.triggerId)) throw driftError(["getTrigger"]);
      const inspect = async () => {
        await verifyExtraEntrypoints(functionName, async () => false, undefined, signal, true, expected.triggerId);
        const { body } = await verificationCall<any>(signal, () =>
          client.getTriggerWithOptions(functionName, "http", {}, VERIFICATION_READ_RUNTIME));
        if (body?.triggerName !== "http" || body.triggerType !== "http" || body.triggerId !== expected.triggerId ||
            (body.qualifier ?? "LATEST") !== "LATEST" ||
            (body.status != null && !["Enable", "Enabled"].includes(body.status)) ||
            (body.targetArn != null && body.targetArn !== expected.functionArn)) throw driftError(["getTrigger"]);
        const result = inspectPrivateTrigger(body, config, target);
        if (result.endpoint !== expected.endpoint || !Array.isArray(result.actual.methods) ||
            !isDeepStrictEqual([...result.actual.methods].sort(), [...HTTP_METHODS].sort())) throw driftError(["getTrigger"]);
        await verifyDeployment();
        return result;
      };
      return originCall("verifyApigTrigger", async () => {
        const original = await inspect();
        if (!preflight || original.exempt) return original.exempt;
        await preflight();
        const latest = await inspect();
        if (!isDeepStrictEqual(original.actual, latest.actual)) throw driftError(["getTrigger"]);
        const triggerConfig = JSON.stringify({
          ...latest.actual, authConfig: { ...latest.auth, WhiteList: INTERNAL_WHITE_LIST },
        });
        // Provider pagination and GetFunction can outlive the SQL selection.
        if (!current || await current() !== true) throw driftError(["providerFunction"]);
        // No create, fallback, or automatic retry. Reconcile a lost reply
        // through a fresh read on the next controller pass.
        await writeOrigin(signal, () => client.updateTriggerWithOptions(functionName, "http",
          new $fc.UpdateTriggerRequest({ body: new $fc.UpdateTriggerInput({ triggerConfig }) }), {}, VERIFICATION_READ_RUNTIME));
        if (!(await inspect()).exempt) throw driftError(["authConfig.WhiteList"]);
        return true;
      });
    },

    async readPrivateOriginSecurity(functionName: string, target: OriginTarget, storedEndpoint: string, signal?: AbortSignal): Promise<OriginSecuritySummary> {
      const summary: OriginSecuritySummary = { status: "unavailable", internetUrlDisabled: null, customDomainAuth: "none", httpsOnly: null, driftFields: [] };
      try {
        const endpoint = await this.readPrivateOrigin(functionName, target, signal);
        summary.internetUrlDisabled = true;
        summary.httpsOnly = true;
        if (endpoint !== privateFcTriggerUrl(storedEndpoint, cfg.region)) summary.driftFields.push("originEndpoint");
        await verifyExtraEntrypoints(functionName, async () => false, summary.driftFields, signal, signal !== undefined);
        summary.status = summary.driftFields.length ? "drift" : "protected";
      } catch (error) {
        const message = (error as Error)?.message ?? "";
        if (error instanceof OriginSecurityDrift) summary.internetUrlDisabled = error.internetUrlDisabled;
        const prefix = "FC origin security drift: ";
        summary.status = message.startsWith(prefix) ? "drift" : "unavailable";
        summary.driftFields.push(...(message.startsWith(prefix)
          ? message.slice(prefix.length).split(", ")
          : [error instanceof OriginProviderError ? error.operation : "originAuth"]));
      }
      return summary;
    },

    /** Configure only the current app's controlled domain, then verify all target mappings. */
    async ensureCustomDomain(functionName: string, domainName: string, target: OriginTarget, signal?: AbortSignal): Promise<string> {
      const config = requireOriginConfig(cfg);
      if (cfg.fcEntry) throw driftError(["fcEntry"]);
      assertOriginTarget(config, domainName, target);
      resolveAppFunctionName({ ...target, fcFunctionName: functionName });
      const body = {
        protocol: "HTTP",
        routeConfig: new $fc.RouteConfig({ routes: [new $fc.PathConfig({ path: "/*", functionName, qualifier: "LATEST" })] }),
        authConfig: new $fc.AuthConfig({ authType: "jwt", authInfo: JSON.stringify(jwtInfo(config, target)) }),
      };
      let operation = "createCustomDomain";
      await originCall("ensureCustomDomain", () => retryOriginPropagation(async () => {
        operation = "createCustomDomain";
        try {
          await writeOrigin(signal, () => client.createCustomDomain(
            new $fc.CreateCustomDomainRequest({ body: new $fc.CreateCustomDomainInput({ domainName, ...body }) })));
        } catch (e) {
          if (!isAlreadyExists(e)) throw e;
          operation = "updateCustomDomain";
          await writeOrigin(signal, () => client.updateCustomDomain(domainName,
            new $fc.UpdateCustomDomainRequest({ body: new $fc.UpdateCustomDomainInput(body) })));
        }
      }, signal), () => operation);
      const summary = await this.readOriginSecurity(functionName, domainName, target, signal);
      if (summary.status !== "protected") throw driftError(summary.driftFields);
      return `http://${domainName}`;
    },

    /** Read-only; never return provider config, symmetric JWKS, request objects or PEM. */
    async readOriginSecurity(functionName: string, domainName: string, target: OriginTarget, signal?: AbortSignal): Promise<OriginSecuritySummary> {
      const summary: OriginSecuritySummary = { status: "unavailable", internetUrlDisabled: null, customDomainAuth: "unknown", httpsOnly: null, driftFields: [] };
      try {
        const config = requireOriginConfig(cfg);
        assertOriginTarget(config, domainName, target);
        resolveAppFunctionName({ ...target, fcFunctionName: functionName });
        const trigger: any = await originCall("getTrigger", () =>
          verificationCall(signal, () => client.getTrigger(functionName, "http")));
        const disabled = jsonObject(trigger?.body?.triggerConfig)?.disableURLInternet;
        summary.internetUrlDisabled = typeof disabled === "boolean" ? disabled : null;
        if (disabled !== true) summary.driftFields.push("disableURLInternet");
        const domain: any = await originCall("getCustomDomain", () =>
          verificationCall(signal, () => client.getCustomDomain(domainName)));
        const auth = domain?.body?.authConfig?.authType;
        summary.customDomainAuth = auth === "jwt" ? "jwt" : auth === "anonymous" ? "none" : "unknown";
        summary.httpsOnly = domain?.body?.protocol ? domain.body.protocol === "HTTPS" : null;
        summary.driftFields.push(...domainDrift(domain?.body, functionName, config, target));

        await verifyExtraEntrypoints(functionName, async domain => {
          if (domain === domainName) return true;
          const alias: any = await originCall("getCustomDomain", () =>
            verificationCall(signal, () => client.getCustomDomain(domain)));
          return domainDrift(alias?.body, functionName, config, target, true).length === 0;
        }, summary.driftFields, signal);
        summary.driftFields = [...new Set(summary.driftFields)];
        summary.status = summary.driftFields.length ? "drift" : "protected";
      } catch (error) {
        if (error instanceof FunctionReadbackTimeoutError) throw error;
        summary.status = "unavailable";
        summary.driftFields.push(error instanceof OriginProviderError ? error.operation : "originAuth");
        summary.driftFields = [...new Set(summary.driftFields)];
      }
      return summary;
    },

    /** Drop an app's custom domain. Best-effort: a missing one is done. */
    async deleteCustomDomain(domainName: string): Promise<void> {
      try {
        await client.deleteCustomDomain(domainName);
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    },
  };
  return {
    ...ops,
    ensureScopedFunction(name: string, args: EnsureFunctionArgs, prepareWrite: NonNullable<EnsureFunctionArgs["prepareWrite"]>) {
      return ops.ensureFunction(name, { ...args, prepareWrite });
    },
  };
}

/** Managed A1 environments require an account-addressable FC endpoint. */
export function appComputeAccount(region: string, env: NodeJS.ProcessEnv): string | null {
  const host = fcEndpoint(region, env).replace(/^https:\/\//, "");
  const account = host.split(".")[0];
  if (!/^\d+$/.test(account) || (env.ALIYUN_ACCOUNT_ID && env.ALIYUN_ACCOUNT_ID.trim() !== account)) return null;
  return [account + "." + region + ".fc.aliyuncs.com", account + "." + region + "-internal.fc.aliyuncs.com"]
    .includes(host) ? account : null;
}
