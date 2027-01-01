import { createHash } from "node:crypto";
import postgres from "postgres";
import { infraEnv, infraProfileNames, normalizeInfraProfile } from "../app-platform/infra.js";
import { resolveAppPlatform, type InventoryDriver, type InventoryPin } from "../app-platform/index.js";
import { pgNames, pgEndpoints } from "../provisioning/pg-name.js";
import { withDatabaseName } from "../provisioning/app-postgres.js";
import type { Resource } from "./classify.js";
import type { Source, Receipt } from "./evidence.js";
import { namespace, type Orphan, type OrphanProof } from "./inventory.js";

type Pin = InventoryPin & { dbHost?: string; instance?: string; history?: Record<string, Receipt> };
type Pins = { orphanProof?: OrphanProof; profiles: Record<string, Pin> };
export type Placement = Partial<Pin> & { account: string; region: string; driver?: InventoryDriver };
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("inventory_evidence_unverified");
}

export function placement(pins: Pins, name: string | null): Placement {
  const pin = pins.profiles[normalizeInfraProfile(name) ?? "default"];
  const { platform } = resolveAppPlatform(name);
  verify(platform?.inventory && pin && platform.bucket === pin.bucket && platform.region === pin.region);
  const { account, region, bucket, fileBuckets, fcResourceGroupId, legacyBindings } = pin;
  return { ...pin, driver: platform.inventory({ account, region, bucket, fileBuckets, fcResourceGroupId, legacyBindings }) };
}

export async function scanOrphans(pins: Pins, known: ReadonlySet<string>): Promise<Orphan[]> {
  const details: string[] = [];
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

        for (const root of ["apps/", "app-files/", "env-files/", "env-deployments/"]) {
          for (const row of await p.driver.versions(bucket, root)) {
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
            if (pins.orphanProof) {
              verify(root === "apps/" && typeof row.object === "string" && !!row.object &&
                typeof row.version === "string" && !!row.version && typeof row.latest === "boolean" &&
                typeof row.deleted === "boolean" && Number.isSafeInteger(row.size) && row.size >= 0);
              details.push(JSON.stringify([account, region, bucket, row.prefix, row.object,
                row.version, row.latest, row.deleted, row.size]));
            }
            item.versions++;
            if (row.deleted) item.deletes++;
            result.set(id, item);
          }
        }
      }
    }
    if (pins.orphanProof) checkDeletedVersions(details, result.size, pins.orphanProof);
    return [...result.values()];
  } catch {
    throw Error("inventory_bucket_scan_failed");
  }
}

export async function readCatalog(s: Source, p: Placement): Promise<Resource[]> {
  const { region, account, instance } = p;
  const env = infraEnv(s.profile);
  const url = env.APPS_DB_ADMIN_URL;
  verify(
    url &&
      instance &&
      env.APPS_RDS_INSTANCE_ID === instance &&
      (env.APPS_RDS_REGION ?? region) === region &&
      new URL(url).host === p.dbHost,
  );
  const version = pgEndpoints(url, env.APPS_DB_APP_URL);
  const open = (target: string) =>
    postgres(target, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
      connection: { default_transaction_read_only: true, statement_timeout: 15000 },
    });
  const { database: db, schema, role, reader } = pgNames(
    { orgId: s.orgId, appId: s.appId, slug: s.slug },
    s.functionNamingMode === "environment_code" ? s.environmentId : undefined,
  );
  const roles = [role, reader];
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
        kind: "role", version,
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
    resources.push({ account, region, kind: "database", id, prefix: schema, version });
    if (rows.length)
      resources.push({
        account,
        region,
        kind: "schema", version,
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

// Same canonical rows as the independent read-only audit. An object needs
// exactly one current version and it must be a delete marker.
export function checkDeletedVersions(details: string[], prefixes: number, proof: OrphanProof) {
  const keys = new Set<string>(), latest = new Set<string>();
  let deletes = 0;
  for (const line of details) {
    const row = JSON.parse(line);
    const key = JSON.stringify(row.slice(0, 5));
    keys.add(key);
    if (row[7]) deletes++;
    if (row[6]) {
      verify(row[7] && !latest.has(key));
      latest.add(key);
    }
  }
  verify(prefixes > 0 && proof.prefixes === prefixes && proof.versions === details.length &&
    proof.active === 0 && proof.deletes === deletes && proof.latest === latest.size &&
    latest.size === keys.size && keys.size >= prefixes &&
    proof.detailDigest === createHash("sha256").update(JSON.stringify(details.sort())).digest("hex"));
}
