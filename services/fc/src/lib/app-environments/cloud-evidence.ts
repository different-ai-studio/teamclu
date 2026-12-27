import { createHash } from "node:crypto";
import { GetFunctionRequest } from "@alicloud/fc20230330";
import { GetProjectRequest } from "@alicloud/sls20201230";
import {
  GetBucketAclCommand,
  GetBucketLocationCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
} from "@aws-sdk/client-s3";
import postgres from "postgres";
import { infraEnv, infraProfileNames, normalizeInfraProfile } from "../app-platform/infra.js";
import { fcEndpoint, getFcClient } from "../app-platform/aliyun/fc.js";
import { getAppsS3Client, resolveAppsOss, type AppsOssProfile } from "../app-platform/aliyun/oss.js";
import { getSlsClient } from "../app-platform/aliyun/sls.js";
import { resolveAppFunctionName, appManagedOriginHost } from "../apps-function-identity.js";
import { appPublicUrl } from "../apps-public-host.js";
import { appFilesPrefix, appStorageBucket } from "../provisioning/app-files.js";
import { appRoleName, workbenchReaderRole, appSchemaName, orgDatabaseName } from "../provisioning/pg-name.js";
import { withDatabaseName } from "../provisioning/app-postgres.js";
import type { Resource, Snapshot } from "./classify.js";
import type { Source, Receipt } from "./evidence.js";
import { namespace, uuid, type Orphan } from "./inventory.js";

type Pin = {
  account: string;
  region: string;
  bucket: string;
  fileBuckets?: string[];
  dbHost?: string;
  instance?: string;
  history?: Record<string, Receipt>;
};
type Pins = { profiles: Record<string, Pin> };
export type Placement = Partial<Pin> & { account: string; region: string; profile?: AppsOssProfile };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("inventory_evidence_unverified");
}

export function placement(pins: Pins, name: string | null): Placement {
  const pin = pins.profiles[normalizeInfraProfile(name) ?? "default"];
  const env = infraEnv(name);
  const { profile } = resolveAppsOss(env);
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
  return { ...pin, profile };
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
          root === "apps" &&
          (code === "code.zip" ||
            (path.length === 3 && path[0] === "deploys" && uuid.test(path[1]) && path[2] === "code.zip"));
        versions.push({
          prefix: root + "/" + (uuid.test(id) ? id : digest(id ?? "")) + "/",
          object: safe ? code : digest(key),
          version: row.VersionId ? digest(row.VersionId) : "null",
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

async function bucketReader(p: Placement, Bucket: string) {
  verify(Bucket === p.bucket || p.fileBuckets?.includes(Bucket));
  const client = getAppsS3Client(p.profile);
  const [acl, loc] = await Promise.all([
    client.send(new GetBucketAclCommand({ Bucket })),
    client.send(new GetBucketLocationCommand({ Bucket })),
  ]);
  verify(acl.Owner?.ID === p.account && String(loc.LocationConstraint).replace(/^oss-/, "") === p.region);
  return client;
}
export async function scanOrphans(pins: Pins, known: ReadonlySet<string>): Promise<Orphan[]> {
  const seen = new Set<string>(),
    result = new Map<string, Orphan>();
  try {
    for (const name of new Set([...infraProfileNames(), ...Object.keys(pins.profiles)])) {
      const p = placement(pins, name);
      for (const bucket of [p.bucket, ...(p.fileBuckets ?? [])]) {
        const { account, region } = p;
        const key = namespace(account, region, bucket, "");
        if (seen.has(key)) continue;
        seen.add(key);
        const client = await bucketReader(p, bucket);
        for (const root of ["apps/", "app-files/"]) {
          for (const row of await listVersions(client, bucket, root)) {
            const id = namespace(account, region, bucket, row.prefix);
            if (known.has(id)) continue;
            const item = result.get(id) ?? {
              account,
              region,
              bucket,
              prefix: row.prefix,
              versions: 0,
              deletes: 0,
            };
            item.versions++;
            if (row.deleted) item.deletes++;
            result.set(id, item);
          }
        }
      }
    }
    return [...result.values()];
  } catch {
    throw Error("inventory_bucket_scan_failed");
  }
}

async function storage(s: Source, p: Placement): Promise<Resource[]> {
  const { account, region } = p;
  const files = appStorageBucket({ oss_bucket: s.bucket }, p.profile);
  const paths = [
    ["storage", files, appFilesPrefix(s.appId)],
    ["artifact", p.bucket, "apps/" + s.appId + "/"],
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
  receipt?: Receipt,
  client: Pick<
    ReturnType<typeof getFcClient>,
    "getFunction" | "getTrigger" | "getCustomDomain"
  > = getFcClient(p.profile),
  logs: () => Pick<ReturnType<typeof getSlsClient>, "getProject" | "getLogStore"> = () =>
    getSlsClient(p.profile),
) {
  const { account, region, profile } = p;
  const resources: Resource[] = [];
  const target = { ...s, slug: s.slug ?? null };
  const name = resolveAppFunctionName(target);
  verify(/^[a-zA-Z0-9_-]+$/.test(name));

  const absent: Snapshot["runtime"] = { state: "absent" };
  const fn = await client.getFunction(name, new GetFunctionRequest({})).catch((err) => {
    if (err?.code === "FunctionNotFound") return null;
    throw err;
  });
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
  verify(app === s.appId || receipt?.functionId === f.functionId);
  if (receipt?.markerHash)
    verify(digest(f.environmentVariables?.TEAMCLU_DEPLOY_MARKER ?? "") === receipt.markerHash);
  const container = !!f.customContainerConfig;
  if (receipt) verify(container === (s.runtime === "container"));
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
      (!trigger.qualifier || trigger.qualifier === "LATEST") &&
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
  if (receipt) {
    verify(
      receipt.functionId === f.functionId &&
        receipt.artifact === version &&
        receipt.kind === (container ? "image-sha256" : "fc-zip-checksum"),
    );
  }
  const runtime: Snapshot["runtime"] =
    receipt &&
    f.state === "Active" &&
    f.lastUpdateStatus === "Successful" &&
    (!trigger.status || trigger.status === "Enable" || trigger.status === "Enabled")
      ? { state: "serving", id: receipt.attempt }
      : { state: "unknown" };
  return { runtime, resources };
}

export async function readCloud(s: Source, p: Placement, receipt?: Receipt) {
  const [objects, fc] = await Promise.all([storage(s, p), readCompute(s, p, receipt)]);
  const { account, region } = p;
  const resources = [...objects, ...fc.resources];
  const url = appPublicUrl(s.slug, s.appId, p.profile.env, s.codeDomain ? s.appCode : null);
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

export async function readCatalog(s: Source, p: Placement): Promise<Resource[]> {
  const { region, account, instance } = p;
  const env = p.profile.env;
  const url = env.APPS_DB_ADMIN_URL;
  verify(
    url &&
      instance &&
      env.APPS_RDS_INSTANCE_ID === instance &&
      (env.APPS_RDS_REGION ?? region) === region &&
      new URL(url).host === p.dbHost,
  );
  const open = (target: string) =>
    postgres(target, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
      connection: { default_transaction_read_only: true, statement_timeout: 15000 },
    });
  const db = orgDatabaseName(s.orgId),
    schema = appSchemaName(s.slug, s.appId);
  const roles = [appRoleName(s.appId), workbenchReaderRole(s.appId)];
  verify(!new URL(url).searchParams.has("host"));
  const admin = open(url);
  const resources: Resource[] = [];
  try {
    const found =
      await admin`select rolname,rolcanlogin from pg_catalog.pg_roles where rolname in ${admin(roles)} order by rolname`;
    for (const role of found)
      resources.push({
        account,
        region,
        kind: "role",
        id: instance + "/" + role.rolname,
        login: role.rolcanlogin,
      });
    if (!(await admin`select 1 from pg_catalog.pg_database where datname=${db}`).length) return resources;
  } finally {
    await admin.end();
  }
  const sql = open(withDatabaseName(url, db));
  try {
    const [target] = await sql`select current_database() as name`;
    verify(target?.name === db);
    const rows = await sql`select n.nspname,pg_catalog.pg_get_userbyid(n.nspowner) as owner,
      r.rolname,pg_catalog.has_schema_privilege(r.oid,n.oid,'USAGE') as usage,
      pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE') as create_ok
      from pg_catalog.pg_namespace n left join pg_catalog.pg_roles r on r.rolname in ${sql(roles)}
      where current_database()=${db} and n.nspname=${schema} order by r.rolname`;
    const id = instance + "/" + db;
    resources.push({ account, region, kind: "database", id, prefix: schema });
    if (rows.length)
      resources.push({
        account,
        region,
        kind: "schema",
        id: id + "/" + schema,
        permissions: [
          "owner=" + rows[0].owner,
          ...rows
            .filter((r) => r.rolname)
            .map((r) => r.rolname + ":usage=" + r.usage + ",create=" + r.create_ok),
        ],
      });
    return resources;
  } finally {
    await sql.end();
  }
}
