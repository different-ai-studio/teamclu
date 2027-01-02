import { privateFcTriggerUrl } from "../../apps-origin-auth.js";
import { createHash } from "node:crypto";
import { GetFunctionRequest, ListAliasesRequest, ListFunctionVersionsRequest } from "@alicloud/fc20230330";
import { GetProjectRequest } from "@alicloud/sls20201230";
import {
  GetBucketAclCommand,
  GetBucketLocationCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
} from "@aws-sdk/client-s3";
import { fcEndpoint, functionExistsInGroup, getFcClient } from "./fc.js";
import { getAppsS3Client, type AppsOssProfile } from "./oss.js";
import { getSlsClient } from "./sls.js";
import { resolveAppFunctionName, appManagedOriginHost } from "../../apps-function-identity.js";
import { appCurrentPublicUrl } from "../../apps-public-host.js";
import { appFilesPrefix, appStorageBucket } from "../../provisioning/app-files.js";
import type { Resource, Snapshot } from "../../app-environments/classify.js";
import type { Receipt } from "../../app-environments/evidence.js";
import { uuid } from "../../app-environments/inventory.js";
import type { InventoryCloudSource as Source, InventoryPin, InventoryDriver } from "../provider.js";

type Placement = Partial<InventoryPin> & { account: string; region: string; profile?: AppsOssProfile };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("inventory_evidence_unverified");
}

export function aliyunInventory(profile: AppsOssProfile, pin: InventoryPin): InventoryDriver {
  const env = profile.env;
  verify(profile && pin && /^[0-9]{10,24}$/.test(pin.account) && /^[a-z0-9-]+$/.test(pin.region));
  verify(profile.bucket === pin.bucket && profile.region === pin.region);
  verify(
    [`https://oss-${pin.region}.aliyuncs.com`, `https://oss-${pin.region}-internal.aliyuncs.com`].includes(
      profile.endpoint.replace(/\/$/, ""),
    ),
  );
  const endpoint = fcEndpoint(profile.region, env).replace(/^https:\/\//, "");
  verify(
    [
      pin.account + "." + pin.region + ".fc.aliyuncs.com",
      pin.account + "." + pin.region + "-internal.fc.aliyuncs.com",
    ].includes(endpoint),
  );
  verify(!env.ALIYUN_ACCOUNT_ID || env.ALIYUN_ACCOUNT_ID === pin.account);

  const placement = { ...pin, profile };
  return {
    compute: (source, receipt) => readCloud(source, placement, receipt),
    storage: (source) => readStorage(source, placement),
    async verifyBucket(bucket, signal) {
      await bucketReader(placement,bucket,undefined,signal);
    },
    async versions(bucket, prefix) {
      return listVersions(await bucketReader(placement, bucket), bucket, prefix);
    },
  };
}
type Version = {
  prefix: string;
  object: string;
  version: string;
  latest: boolean;
  deleted: boolean;
  size: number;
};
type Listing = {
  send(command: ListObjectVersionsCommand): Promise<Partial<ListObjectVersionsCommandOutput>>;
};
export async function listVersions(client: Listing, bucket: string, prefix: string) {
  const versions: Version[] = [];
  const seen = new Set<string>();
  let KeyMarker: string, VersionIdMarker: string;
  for (;;) {
    const page = await client.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker }),
    );
    verify(typeof page.IsTruncated === "boolean");
    for (const deleted of [false, true]) {
      for (const row of (deleted ? page.DeleteMarkers : page.Versions) ?? []) {
        const key = row.Key;
        verify(key?.startsWith(prefix));
        const [root, id, ...path] = key.split("/");
        const code = path.join("/");
        const safe =
          (root === "env-deployments" && path.length === 2 && uuid.test(path[0]) && path[1] === "code.zip") ||
          root === "apps" &&
          (code === "code.zip" ||
            (path.length === 3 && path[0] === "deploys" && uuid.test(path[1]) && path[2] === "code.zip"));
        // OSS null versions can be overwritten without changing the version
        // identifier. Bind the historical ZIP to its object metadata as well.
        let version = row.VersionId ? digest(row.VersionId) : "null";
        if (safe && !deleted && (!row.VersionId || row.VersionId === "null")) {
          verify("ETag" in row && row.ETag);
          version = digest(JSON.stringify([row.ETag, row.LastModified]));
        }
        versions.push({
          prefix: root + "/" + (uuid.test(id) ? id : digest(id ?? "")) + "/",
          object: safe ? code : digest(key),
          version,
          latest: row.IsLatest === true,
          deleted,
          size: "Size" in row ? Number(row.Size) : 0,
        });
      }
    }
    if (!page.IsTruncated) return versions;
    KeyMarker = page.NextKeyMarker;
    VersionIdMarker = page.NextVersionIdMarker;
    const token = JSON.stringify([KeyMarker, VersionIdMarker]);
    verify(KeyMarker && !seen.has(token));
    seen.add(token);
  }
}

export async function verifiedBucket(profile: AppsOssProfile, account: string, region: string, bucket: string, client: ReturnType<typeof getAppsS3Client>) {
  verify(profile.region === region && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket));
  verify([`https://oss-${region}.aliyuncs.com`, `https://oss-${region}-internal.aliyuncs.com`].includes(
    profile.endpoint.replace(/\/$/, "")));
  return bucketReader({ profile, account, region, bucket }, bucket, client);
}

async function bucketReader(p: Placement, Bucket: string, client = getAppsS3Client(p.profile), signal?:AbortSignal) {
  verify(Bucket === p.bucket || p.fileBuckets?.includes(Bucket));
  const [acl, loc] = await Promise.all([
    client.send(new GetBucketAclCommand({ Bucket }), {abortSignal:signal}),
    client.send(new GetBucketLocationCommand({ Bucket }), {abortSignal:signal}),
  ]);
  verify(acl.Owner?.ID === p.account && String(loc.LocationConstraint).replace(/^oss-/, "") === p.region);
  return client;
}
async function readStorage(s: Source, p: Placement): Promise<Resource[]> {
  const { account, region } = p;
  const files = appStorageBucket({ oss_bucket: s.bucket }, p.profile);
  const native = s.functionNamingMode === "environment_code";
  if (native) verify(uuid.test(s.environmentId));
  const paths = [
    ["storage", files, native ? "env-files/" + s.environmentId + "/" : appFilesPrefix(s.appId)],
    ["artifact", p.bucket, native ? "env-deployments/" + s.environmentId + "/" : "apps/" + s.appId + "/"],
  ] as const;
  return Promise.all(
    paths.map(async ([kind, id, prefix]) => {
      const versions = await listVersions(await bucketReader(p, id), id, prefix);
      const metadata = versions.map((row) => JSON.stringify(row)).sort();
      return { account, region, kind, id, prefix, version: digest(JSON.stringify(metadata)), versions };
    }),
  );
}

export async function readCompute(
  s: Source,
  p: Placement,
  receipt?: Receipt & { stableVersionId?: string },
  client: Pick<
    ReturnType<typeof getFcClient>,
    "getFunction" | "getTrigger" | "getCustomDomain"
  > & Partial<Pick<ReturnType<typeof getFcClient>, "getAlias" | "listFunctions">> = getFcClient(p.profile),
  logs: () => Pick<ReturnType<typeof getSlsClient>, "getProject" | "getLogStore"> = () =>
    getSlsClient(p.profile),
) {
  const { account, region, profile } = p;
  const resources: Resource[] = [];
  const target = { ...s, slug: s.slug ?? null };
  const name = resolveAppFunctionName(target);
  verify(/^[a-zA-Z0-9_-]+$/.test(name));

  const absent: Snapshot["runtime"] = { state: "absent" };
  const stable = receipt?.stableVersionId;
  if (stable !== undefined) {
    verify(typeof stable === "string" && /^[1-9][0-9]*$/.test(stable) && client.getAlias);
    const alias = (await client.getAlias(name, "stable")).body;
    verify(alias?.aliasName === "stable" && alias.versionId === stable &&
      !Object.keys(alias.additionalVersionWeight ?? {}).length && privateFcTriggerUrl(s.endpoint, region));
  }
  const fn = await client.getFunction(name, new GetFunctionRequest({ qualifier: stable })).catch(async (err) => {
    if (err?.code === "FunctionNotFound") return null;
    // A group-scoped audit identity can be denied GetFunction for an unused
    // name. Never infer absence from the denial itself or contradict a deployment.
    const group = p.fcResourceGroupId;
    if (
      err?.statusCode === 403 && err.code === "AccessDenied" &&
      typeof group === "string" && /^rg-[a-zA-Z0-9]+$/.test(group) &&
      !receipt && !s.endpoint && (s.status == null || s.status === "not_deployed") &&
      client.listFunctions &&
      !(await functionExistsInGroup(group, name, request => client.listFunctions(request)))
    ) return null;
    throw err;
  });
  if (stable) verify(fn);
  if (fn === null) return { resources, runtime: absent };
  verify(fn?.body);
  const f = fn.body;
  verify(
    f?.functionArn === "acs:fc:" + region + ":" + account + ":functions/" + name &&
      f.functionName === name &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(f.functionId ?? ""),
  );
  verify(s.fcFunctionName === name);
  const app = f.environmentVariables?.TEAMCLU_APP_ID;
  verify(!app || app === s.appId);
  // An independently captured legacy observation is never a deployment receipt.
  const binding = p.legacyBindings?.[digest(s.appId)];
  const observed = binding !== undefined;
  verify(observed || app === s.appId || receipt?.functionId === f.functionId);
  if (receipt?.markerHash)
    verify(digest(f.environmentVariables?.TEAMCLU_DEPLOY_MARKER ?? "") === receipt.markerHash);
  const container = !!f.customContainerConfig;
  if (receipt || s.status === "live") verify(container === (s.runtime === "container"));
  const version = container
    ? /@sha256:([a-f0-9]{64})$/.exec(f.customContainerConfig.resolvedImageUri)?.[1]
    : f.codeChecksum;
  verify(container ? !!version : /^[0-9]{1,20}$/.test(version ?? ""));
  resources.push({ account, region, kind: "function", id: f.functionId, version });
  if (container) resources.push({ account, region, kind: "image", id: "sha256:" + version, version });
  const project = f.logConfig?.project,
    store = f.logConfig?.logstore;
  if (project || store) {
    verify(project && store && /^[a-zA-Z0-9_-]+$/.test(project) && /^[a-zA-Z0-9_-]+$/.test(store));
    const sls = logs();
    const info = (await sls.getProject(project, new GetProjectRequest({}))).body;
    verify(info?.owner === account && info.region === region && info.projectName === project);
    verify((await sls.getLogStore(project, store)).body?.logstoreName === store);
    resources.push({ account, region, kind: "log", id: project + "/" + store, prefix: name });
  }
  const trigger = (await client.getTrigger(name, "http")).body;
  verify(
    trigger?.triggerType === "http" &&
      trigger.triggerName === "http" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(trigger.triggerId ?? "") &&
      (stable ? trigger.qualifier === "stable" && privateFcTriggerUrl(trigger.httpTrigger?.urlIntranet, region) ===
        privateFcTriggerUrl(s.endpoint, region) : (!trigger.qualifier || trigger.qualifier === "LATEST")) &&
      (!trigger.targetArn || trigger.targetArn === f.functionArn),
  );
  resources.push({
    account,
    region,
    kind: "trigger",
    id: trigger.triggerId,
    version: trigger.qualifier ?? "LATEST",
  });
  verify(s.endpoint && /^https?:\/\/[a-zA-Z0-9.-]+\/?$/.test(s.endpoint));
  const host = new URL(s.endpoint).hostname;
  if (
    ![trigger.httpTrigger?.urlInternet, trigger.httpTrigger?.urlIntranet].some(
      (url) => url && url.replace(/\/$/, "") === s.endpoint.replace(/\/$/, ""),
    )
  ) {
    verify(!observed);
    verify(host === appManagedOriginHost(target, profile.env));
    const domain = (await client.getCustomDomain(host)).body;
    const routes = domain?.routeConfig?.routes;
    verify(
      domain?.accountId === account &&
        domain.domainName === host &&
        routes?.length &&
        routes.every((r) => r.functionName === name && (!r.qualifier || r.qualifier === "LATEST")),
    );
  }
  resources.push({ account, region, kind: "endpoint", id: host });
  if (observed) {
    const last = s.history?.filter(h => h.kind === "deploy").at(-1);
    const env = f.environmentVariables ?? {};
    const origin = privateFcTriggerUrl(s.endpoint, region);
    verify(typeof binding === "string" && /^[a-f0-9]{64}$/.test(binding) &&
      !receipt && Array.isArray(s.receipts) && !s.receipts.length &&
      !Object.hasOwn(env, "TEAMCLU_APP_ID") && !Object.hasOwn(env, "TEAMCLU_APP_ENVIRONMENT_ID") &&
      !s.environmentId && !s.environmentCode && s.status === "live" &&
      s.functionNamingMode === "app_code" && name === s.appCode &&
      uuid.test(s.appId) && uuid.test(s.tenantId) && last && uuid.test(last.id) &&
      last.status === "succeeded" && !s.history.some(h => h.in_flight || h.status === "running" || h.status === "pending") &&
      Array.isArray(s.operations) && !s.operations.length &&
      origin && origin === privateFcTriggerUrl(trigger.httpTrigger?.urlIntranet, region) &&
      typeof version === "string" &&
      binding === digest(JSON.stringify([account, region, s.tenantId, s.appId, name, last.id,
        f.functionId, trigger.triggerId, s.endpoint, container ? "image-sha256" : "fc-zip-checksum",
        version, digest(env.TEAMCLU_DEPLOY_MARKER ?? "")])));
  }
  if (receipt) {
    verify(
      receipt.functionId === f.functionId &&
        receipt.artifact === version &&
        receipt.kind === (container ? "image-sha256" : "fc-zip-checksum"),
    );
  }
  // Only legacy live inventory can adopt an observed instance. A failed
  // update still needs independent evidence of the prior serving attempt.
  const legacy = s.status === "live" &&
    (s.functionNamingMode === "legacy" || s.functionNamingMode === "app_code");
  const nullable = legacy && !container;
  const settled = (f.state === "Active" || (nullable && f.state == null)) &&
    (f.lastUpdateStatus === "Successful" || (nullable && f.lastUpdateStatus == null));
  const enabled = trigger.status == null || trigger.status === "Enable" || trigger.status === "Enabled";
  let runtime: Snapshot["runtime"] = { state: "unknown" };
  if (settled && enabled && (receipt || legacy)) {
    const identity = JSON.stringify([account, region, s.appId, f.functionId, container ? "image" : "zip", version]);
    runtime = {
      state: "serving",
      id: receipt?.attempt ?? "legacy-adoption:" + digest(identity),
      ...(!receipt && { adopted: true as const }),
      ...((f.state == null || f.lastUpdateStatus == null) && { zipStatusMissing: true as const }),
    };
  }
  return { runtime, resources };
}

async function readCloud(s: Source, p: Placement, receipt?: Receipt) {
  const fc = await readCompute(s, p, receipt);
  const { account, region } = p;
  const resources = [...fc.resources];
  const url = appCurrentPublicUrl({ ...s, id: s.appId, slug: s.slug, usesAppCodeDomain: s.codeDomain }, p.profile.env);
  if (url)
    resources.push({ account, region, kind: "domain", id: new URL(url).hostname, version: "platform" });
  if (s.customDomain) {
    verify(/^[a-z0-9.-]+$/.test(s.customDomain));
    resources.push({
      account,
      region,
      kind: "domain",
      id: s.customDomain,
      version: s.verifiedAt ? "verified" : "pending",
    });
  }
  return { resources, runtime: fc.runtime };
}

/** False means the exact resource is already gone. Unknown ownership fails closed. */
export async function verifyRemoval(
  client: Pick<ReturnType<typeof getFcClient>, "getFunction" | "getTrigger" | "getCustomDomain" | "listFunctions">,
  r: import("../../app-environments/resources.js").ResourceTarget,
  step: string,
  target: string,
  resourceGroupId?: string,
): Promise<boolean> {
  const name = r.functionName;
  verify(r.functionId && (step === "originDomain" || target === name));
  const fn = await client.getFunction(name, new GetFunctionRequest({})).catch(async error => {
    if (error?.code === "FunctionNotFound") return null;
    // A deleted function loses its group-scoped GetFunction grant. An
    // existing or ambiguous match must never authorize removal by name.
    if (step === "function" && resourceGroupId && error?.statusCode === 403 && error.code === "AccessDenied" &&
        !(await functionExistsInGroup(resourceGroupId, name, request => client.listFunctions(request)))) return null;
    throw error;
  });
  const arn = "acs:fc:" + r.region + ":" + r.account + ":functions/" + name;
  if (fn !== null) {
    const body = fn.body;
    verify(body?.functionId === r.functionId && body.functionArn === arn && body.functionName === name &&
      (!body.environmentVariables?.TEAMCLU_APP_ID || body.environmentVariables.TEAMCLU_APP_ID === r.appId) &&
      (!body.environmentVariables?.TEAMCLU_APP_ENVIRONMENT_ID || body.environmentVariables.TEAMCLU_APP_ENVIRONMENT_ID === r.environmentId));
  }
  if (step === "originDomain") {
    const domain = await client.getCustomDomain(target).catch(error => {
      if (error?.code === "CustomDomainNotFound") return null;
      throw error;
    });
    if (domain === null) return false;
    const routes = domain.body?.routeConfig?.routes;
    verify(domain.body?.accountId === r.account && domain.body.domainName === target && routes?.length &&
      routes.every(route => route.functionName === name && (!route.qualifier || route.qualifier === "LATEST")));
    return true;
  }
  if (fn === null) return false;
  if (step === "function") return true;
  verify(step === "httpTrigger");
  const trigger = await client.getTrigger(name, "http").catch(error => {
    if (error?.code === "TriggerNotFound") return null;
    throw error;
  });
  if (trigger === null) return false;
  const stored = r.bindings.find(binding => binding.purpose === "trigger");
  if (typeof r.generation === "string") verify(stored?.is_exclusive && stored.external_id);
  const t = trigger.body;
  verify(t?.triggerType === "http" && t.triggerName === "http" && t.triggerId &&
    (!stored || stored.external_id === t.triggerId) && (!t.targetArn || t.targetArn === arn) &&
    (stored?.evidence?.version === "stable" ? t.qualifier === "stable" : (!t.qualifier || t.qualifier === "LATEST")));
  return true;
}

// An exclusive FC function owns its aliases and published versions. Re-list
// the first page after each batch, so a partially deleted batch is resumable.
export async function deleteChildren(
  client: Pick<ReturnType<typeof getFcClient>, "getFunction" | "getTrigger" | "getCustomDomain" | "listFunctions" |
    "listAliases" | "listFunctionVersions" | "deleteAlias" | "deleteFunctionVersion">,
  r: import("../../app-environments/resources.js").ResourceTarget,
  step: "aliases" | "versions", signal: AbortSignal, beforeDelete?: () => void, resourceGroupId?: string,
) {
  verify(r.bindings.some(b => b.purpose === "function" && b.is_exclusive && b.external_id === r.functionId));
  const name = r.functionName;
  while (await verifyRemoval(client, r, "function", name, resourceGroupId)) {
    signal.throwIfAborted();
    const page = step === "aliases"
      ? (await client.listAliases(name, new ListAliasesRequest({}))).body
      : (await client.listFunctionVersions(name, new ListFunctionVersionsRequest({}))).body;
    const ids = step === "aliases" && page && "aliases" in page ? page.aliases?.map(a => a.aliasName) :
      step === "versions" && page && "versions" in page ? page.versions?.map(v => v.versionId) : undefined;
    verify(ids && (ids.length || !page?.nextToken));
    if (!ids.length) return;
    for (const id of ids) {
      verify(id && (step === "aliases" ? /^[A-Za-z0-9_-]+$/.test(id) : /^[0-9]+$/.test(id)));
      if (!await verifyRemoval(client, r, "function", name, resourceGroupId)) return;
      signal.throwIfAborted();
      beforeDelete?.();
      if (step === "aliases") await client.deleteAlias(name, id);
      else await client.deleteFunctionVersion(name, id);
    }
  }
}
