/**
 * The cloud underneath the app platform, as the platform's own code sees it.
 *
 * Three drivers, one per capability that sits on a vendor SDK today:
 * compute (Function Compute), object storage (OSS / S3 + STS) and logs (SLS).
 * The platform's other dependencies are already vendor-neutral and stay where
 * they are: the image registry is any Docker registry (config only, the push
 * happens on the developer's machine), the database is a Postgres URL, and the
 * edge is Caddy / Traefik plus DNS.
 *
 * Everything outside `app-platform/` reaches the cloud through
 * {@link resolveAppPlatform}; only `aliyun/` constructs SDK clients, which
 * `test/app-platform/boundary.test.ts` enforces. Swapping the provider — a fake
 * in tests, another vendor later — means implementing these interfaces, not
 * editing the deploy path.
 *
 * The method shapes are the ones the deploy, teardown, storage and logs code
 * already consumed from the Aliyun wrappers, unchanged: this step draws the
 * line, it does not redesign what crosses it. See
 * docs/specs/2026-11-24-app-platform-infra-decoupling-design.md §4 / §8 (P0).
 */
import type { ZipArtifact } from "../app-environments/archive-evidence.js";
import type { Source, Receipt } from "../app-environments/evidence.js";
import type { Resource, Snapshot } from "../app-environments/classify.js";
import type { OriginSecuritySummary, OriginTarget } from "../apps-origin-auth.js";
import type { RuntimeDiscovery } from "../provisioning/app-runtime-catalog.js";
import type { AppStorageOps } from "../provisioning/app-storage.js";
import type { EnsureFunctionArgs, FcOpsConfig } from "./aliyun/fc.js";
import type { SlsRow } from "./aliyun/sls.js";

/** Per-call options. The provider owns the account, resource group and network settings. */
export type ComputeOptions = Omit<FcOpsConfig, "bucket" | "region" | "role" | "vpc" | "resourceGroupId"> & {
  /** Defaults to the platform region. */
  region?: string;
};

/** Where a just-written function stands: servable, still starting, or failed. */
export type FunctionReadiness =
  | { status: "ready" }
  | { status: "pending"; reason?: string }
  | { status: "failed"; reason: string }
  | { status: "timeout"; reason?: string };

/** Only a dispatched alias write with a lost response permits reconciliation. */
export class AliasWriteOutcomeUnknownError extends Error {
  constructor() {
    super("fc_version_write_unknown");
    this.name = "AliasWriteOutcomeUnknownError";
  }
}

/** Archive preparation failed or FC explicitly rejected the pinned checksum.
 * Never infer this outcome from a transport error's code or text. */
export class FunctionArchiveRejectedError extends Error {
  readonly code = "ArchiveChecksumUnavailable";
  constructor() {
    super("App archive checksum unavailable before Function Compute write");
    this.name = "FunctionArchiveRejectedError";
  }
}

/** The write was conclusively rejected before being applied. Never attach the SDK request or error. */
export class FunctionWriteRejectedError extends Error {
  constructor(readonly operation: "create" | "update") {
    super(operation === "create" ? "The provider rejected function creation" : "The provider rejected the function update");
    this.name = "FunctionWriteRejectedError";
  }
}

/** The compute platform says a function failed to start or to apply its last update. */
export class FunctionNotReadyError extends Error {
  constructor(readonly functionName: string, readonly reason: string) {
    super(`the platform could not start ${functionName}: ${reason}`);
    this.name = "FunctionNotReadyError";
  }
}

export type FunctionDeployEvidence = {
  functionId: string;
  deployMarker: string;
  artifactKind: "fc-zip-checksum" | "image-sha256";
  artifactIdentity: string;
};

/** Read the exact just-written function. The first read may wait for readiness. */
export type FunctionDeployVerifier = (wait: boolean) => Promise<FunctionDeployEvidence>;

/** Operations on one app's function and its entrypoints. */
export interface ComputeOps {
  functionExists(functionName: string, signal?: AbortSignal): Promise<boolean>;
  ensureFunction(functionName: string, args: EnsureFunctionArgs): Promise<void | FunctionDeployVerifier>;
  /**
   * Resolve once the platform can serve the function `ensureFunction` wrote,
   * or with `timeout`; throw {@link FunctionNotReadyError} when it failed.
   */
  waitUntilReady(functionName: string, opts?: { requireReportedState?: boolean }): Promise<FunctionReadiness>;
  setMinInstances(functionName: string, minInstances: number, signal?: AbortSignal): Promise<{ changed: boolean }>;
  deleteFunction(functionName: string): Promise<void>;
  readHttpTriggerId?(name: string, signal?: AbortSignal): Promise<string>;
  deleteHttpTrigger(functionName: string): Promise<void>;
  ensureHttpTrigger(functionName: string, signal?: AbortSignal): Promise<{ internetUrlDisabled: true }>;
  ensurePrivateOrigin(functionName: string, target: OriginTarget, signal?: AbortSignal, originKeyInjected?: boolean): Promise<string>;
  readPrivateOrigin(functionName: string, target: OriginTarget, signal?: AbortSignal): Promise<string>;
  verifyApigTrigger?(
    functionName: string, target: OriginTarget,
    expected: { endpoint: string; triggerId: string; functionArn: string },
    verifyDeployment: () => Promise<void>, signal: AbortSignal, preflight?: () => Promise<void>,
    current?: () => Promise<boolean>,
  ): Promise<boolean>;
  readPrivateOriginSecurity(
    functionName: string,
    target: OriginTarget,
    storedEndpoint: string,
    signal?: AbortSignal,
  ): Promise<OriginSecuritySummary>;
  ensureCustomDomain(functionName: string, domainName: string, target: OriginTarget, signal?: AbortSignal): Promise<string>;
  readOriginSecurity(
    functionName: string,
    domainName: string,
    target: OriginTarget,
    signal?: AbortSignal,
  ): Promise<OriginSecuritySummary>;
  deleteCustomDomain(domainName: string): Promise<void>;
}

export interface ComputeDriver {
  deleteChildren?(resources: import("../app-environments/resources.js").ResourceTarget,
    step: "aliases" | "versions", signal: AbortSignal, beforeDelete: () => void): Promise<void>;
  verifyRemoval?(resources: import("../app-environments/resources.js").ResourceTarget,
    step: string, target: string): Promise<boolean>;
  /**
   * Whether calls can reach the provider at all. A method, not a field:
   * resolving the endpoint can throw (an explicit endpoint for another region),
   * and that must surface where the caller asks, as it always has — not when
   * the platform is resolved for, say, the file browser.
   */
  configured(): boolean;
  /**
   * Whether app functions join the private network the apps database sits on.
   * The provider attaches them itself on create / update; callers only ask, to
   * refuse a data_app deploy whose function could not reach its database.
   */
  joinsPrivateNetwork(): boolean;
  ops(options?: ComputeOptions): ComputeOps;
  /** The provider's raw view of one function, for drift checks. */
  getFunction(functionName: string, region: string, signal?: AbortSignal): Promise<unknown>;
  getFunctionVersion?(functionName: string, region: string, qualifier: string, signal: AbortSignal): Promise<unknown>;
  /** What the provider can run, per region: documented runtimes and current layers. */
  readonly runtimes: RuntimeDiscovery;
}

export interface ReleaseArchiveDriver {
  readonly bucket: string;
  readonly region: string;
  prepare(account: string, key: string): Promise<string>;
  seal(input: {
    account: string; key: string; appId: string; attemptId: string;
    expectedDigest: string; beforeWrite: () => Promise<void>;
  }): Promise<ZipArtifact>;
  resolve(input: {
    account: string; appId: string; attemptId: string;
    artifact: ZipArtifact; beforeWrite: () => Promise<void>;
  }): Promise<ZipArtifact>;
}

export interface ObjectStoreDriver {
  /** Optional capability. Missing support must block scoped ZIP publication. */
  readonly releaseArchives?: ReleaseArchiveDriver;
  verifyStagedZip?(key: string, signal?: AbortSignal): Promise<string>;
  /** A URL the developer's machine PUTs the build artifact to. */
  presignPut(key: string, expiresInSeconds: number): Promise<string>;
  /** Delete exact deployment archive keys in this profile’s artifact bucket. */
  deleteArchives?(keys: string[]): Promise<void>;
  /**
   * The S3-style client teardown sends its delete through
   * (`makeTeardownAppDeps`). Structural so a fake needs only `send`.
   */
  readonly client: { send(command: unknown): Promise<unknown> };
  /** The app file store: listing, signed links, quotas, scoped STS credentials. */
  storage(): AppStorageOps;
}

export interface LogsOps {
  /** Create the project, logstore and index if absent. */
  ensureLogStore(): Promise<void>;
  fetchLogPage(args: { topic: string; from: number; to: number; line: number; offset: number }):
    Promise<{ rows: SlsRow[]; complete: boolean }>;
  fetchWindow(args: { topic: string; from: number; to: number; maxRows: number }): Promise<SlsRow[]>;
}

export type LogsDriver =
  | { ops: LogsOps; destination: { project: string; logstore: string }; unavailableReason?: undefined }
  | { ops?: undefined; destination?: undefined; unavailableReason: string };

// Inventory is optional. No provider fallback may infer resource ownership.
export type InventoryPin = {
  account: string;
  region: string;
  bucket: string;
  fileBuckets?: string[];
  fcResourceGroupId?: string;
  legacyBindings?: Record<string, string>;
};
export type InventoryCloudSource = Pick<Source,
  "appId" | "status" | "slug" | "appCode" | "codeDomain" | "environmentId" | "environmentCode" | "functionNamingMode" | "fcFunctionName" | "endpoint" |
  "bucket" | "runtime" | "customDomain" | "verifiedAt"> &
  { tenantId?: string } & Partial<Pick<Source, "history" | "receipts" | "operations">>;
export interface InventoryDriver {
  compute(source: InventoryCloudSource, receipt?: Receipt): Promise<{ resources: Resource[]; runtime: Snapshot["runtime"] }>;
  storage(source: InventoryCloudSource): Promise<Resource[]>;
  verifyBucket?(bucket: string, signal: AbortSignal): Promise<void>;
  versions(bucket: string, prefix: string): Promise<{ prefix: string; deleted: boolean; object?: string; latest?: boolean; version?: string; size?: number }[]>;
}

export interface AppPlatform {
  inventory?(pin: InventoryPin): InventoryDriver;
  /** Where app functions run and the artifact bucket lives. */
  readonly region: string;
  /** The artifact bucket (`apps/<appId>/code.zip`). */
  readonly bucket: string;
  readonly compute: ComputeDriver;
  readonly objectStore: ObjectStoreDriver;
  readonly logs: LogsDriver;
}

export type AppPlatformResolution =
  | { platform: AppPlatform; error?: undefined }
  | { platform?: undefined; error: string };
