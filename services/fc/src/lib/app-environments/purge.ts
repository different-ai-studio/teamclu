import {
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
} from "@aws-sdk/client-s3";
import { lifecycleRpc } from "../app-lifecycle.js";
import { resolveAppPlatform } from "../app-platform/index.js";
import { infraEnv } from "../app-platform/infra.js";
import { purgeEnvironmentDatabase } from "../provisioning/app-database-retirement.js";
import { readGotrueOAuthConfig } from "../provisioning/gotrue-oauth.js";
import { retireRepository, type PurgeRepository } from "../teamclu-apps/forge-repos.js";
import { environmentPilotEnabled, isBindingRevision } from "./access.js";
import { uuid } from "./inventory.js";
import { environmentUnavailable } from "./resolve.js";
import { verifiedResources, type ResourceTarget } from "./resources.js";

type ObjectClient = { send(command: unknown, options?: { abortSignal: AbortSignal }): Promise<any> };
const steps = ["identity", "database", "objects", "repository", "verify"] as const;
type Step = (typeof steps)[number];
type Target = Parameters<typeof verifiedResources>[2] & { status: string; uninstallId?: string };
type PurgeJob = Parameters<typeof retireRepository>[1] & {
  operationId: string;
  owner: string;
  batchId: string;
  targets: Target[];
  oauth: string | null;
  steps: Partial<Record<Step, string>>;
};

function check(ok: unknown): asserts ok {
  if (!ok) environmentUnavailable();
}

// Drain one bounded head page. A continuation token can refer to an
// already deleted version, so the next lease always resumes at the head.
// Keep the latest version/marker of a split key until its history is gone.
export async function sweepVersions(
  client: ObjectClient,
  Bucket: string,
  Prefix: string,
  signal: AbortSignal,
  verifyOnly = false,
) {
  // Only B1 staging and user files belong to an environment purge. T10's
  // separate app-releases namespace can be shared by multiple deployments.
  const parts = Prefix.split("/");
  check(parts.length === 3 && !parts[2] && uuid.test(parts[1]) &&
    ["env-files", "app-files", "apps", "env-deployments"].includes(parts[0]));
  const request = (command: unknown) => {
    signal.throwIfAborted();
    return client.send(command, { abortSignal: signal });
  };
  const args = { Bucket, Prefix, MaxKeys: 32 };
  const uploads = await request(new ListMultipartUploadsCommand({ Bucket, Prefix, MaxUploads: 1 }));
  check(uploads.IsTruncated === false && !uploads.Uploads?.length);
  const items: { Key: string; VersionId: string; order: number }[] = [];
  const page = await request(new ListObjectVersionsCommand(args));
  check(typeof page.IsTruncated === "boolean" && !page.CommonPrefixes?.length);
  const rows = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])];
  check(rows.length <= args.MaxKeys);
  if (page.IsTruncated) {
    // S3 orders keys by UTF-8 bytes. The last key alone may continue.
    check(
      typeof page.NextKeyMarker === "string" &&
        rows.some((row) => row.Key === page.NextKeyMarker && row.VersionId === page.NextVersionIdMarker) &&
        rows.every(
          (row) =>
            typeof row.Key === "string" && Buffer.compare(Buffer.from(row.Key), Buffer.from(page.NextKeyMarker)) <= 0,
        ),
    );
  }
  for (const deleted of [false, true]) {
    for (const row of (deleted ? page.DeleteMarkers : page.Versions) ?? []) {
      const { Key, VersionId, IsLatest } = row;
      check(
        typeof Key === "string" &&
          Key.startsWith(Prefix) &&
          typeof VersionId === "string" &&
          VersionId &&
          typeof IsLatest === "boolean" &&
          !Key.split("/").some((part) => part === ".." || part === "."),
      );
      const path = Key.slice(Prefix.length).split("/");
      if (Prefix.startsWith("env-deployments/"))
        check(path.length === 2 && uuid.test(path[0]) && path[1] === "code.zip");
      if (Prefix.startsWith("apps/"))
        check(
          (path.length === 1 && path[0] === "code.zip") ||
            (path.length === 3 && path[0] === "deploys" && uuid.test(path[1]) && path[2] === "code.zip"),
        );
      if (page.IsTruncated && IsLatest && Key === page.NextKeyMarker) continue;
      items.push({ Key, VersionId, order: IsLatest ? 1 : 0 });
    }
  }
  if (page.IsTruncated) check(page.NextKeyMarker?.startsWith(Prefix) && items.length > 0);

  check(!verifyOnly || items.length === 0);
  for (const { Key, VersionId } of items.sort((a, b) => a.order - b.order)) {
    await request(new DeleteObjectCommand({ Bucket, Key, VersionId }));
  }
  if (page.IsTruncated) return "more";
  const after = await request(new ListObjectVersionsCommand(args));
  const live = await request(new ListObjectsV2Command(args));
  check(
    after.IsTruncated === false &&
      !after.Versions?.length &&
      !after.DeleteMarkers?.length &&
      !after.CommonPrefixes?.length &&
      live.IsTruncated === false &&
      !live.Contents?.length &&
      !live.CommonPrefixes?.length,
  );
}

async function objects(r: ResourceTarget, signal: AbortSignal, verify: boolean) {
  for (const b of r.bindings) {
    if (b.purpose !== "storage" && b.purpose !== "artifact") continue;
    const { platform } = resolveAppPlatform(r.infraProfile);
    check(platform?.inventory && platform.region === r.region && platform.bucket === r.artifactBucket);
    // The provider independently checks the endpoint, bucket ACL owner and
    // location, including a separate file bucket in the same account.
    const inventory = platform.inventory({
      account: r.account,
      region: r.region,
      bucket: r.artifactBucket,
      fileBuckets: [r.fileBucket],
    });
    check(inventory.verifyBucket);
    await inventory.verifyBucket(b.external_id, signal);
    if ((await sweepVersions(platform.objectStore.client, b.external_id, b.subpath, signal, verify)) === "more")
      return "more";
  }
}

async function retireOAuth(id: string, signal: AbortSignal, verify: boolean) {
  const { config } = readGotrueOAuthConfig();
  check(config && uuid.test(id));
  const call = (path: string, method: string) =>
    fetch(config.authUrl + "/admin/oauth/clients" + path, {
      method,
      signal,
      redirect: "error",
      headers: { Authorization: "Bearer " + config.serviceRoleKey, apikey: config.serviceRoleKey },
    });
  const result = await call("/" + id, "GET");
  if (result.status === 404) {
    // A disabled OAuth server returns a generic 404 for every client.
    check((await call("", "GET")).ok);
    return;
  }
  check(!verify && result.ok && ((await result.json()) as { client_id: string }).client_id === id);
  check((await call("/" + id, "DELETE")).ok && (await call("/" + id, "GET")).status === 404);
}

function resolveJob(job: PurgeJob) {
  check(
    environmentPilotEnabled(job.appId) &&
      [job.owner, job.operationId, job.batchId].every((id) => uuid.test(id)) &&
      job.steps &&
      Array.isArray(job.targets) &&
      job.targets.length &&
      job.targets.length <= 3 &&
      new Set(job.targets.map((t) => t.environmentId)).size === job.targets.length &&
      (job.environmentId === null ||
        (job.targets.length === 1 &&
          job.targets[0].environmentId === job.environmentId &&
          job.oauth === null &&
          job.repository === null)),
  );
  return job.targets.map((target) => {
    const { environmentId, app, initial, uninstallId, status } = target;
    check(
      typeof initial === "boolean" &&
        isBindingRevision(target.generation) &&
        (initial || app.function_naming_mode === "environment_code") &&
        app.org_id === job.targets[0].app.org_id &&
        (status === "not_deployed" || (status === "uninstalled" && uninstallId && uuid.test(uninstallId))),
    );
    const r = verifiedResources({ appId: job.appId, environmentId, mode: "active" }, null, target, process.env);
    check(
      !r.functionId &&
        !r.currentDeploymentId &&
        r.bindings.every(
          (b) =>
            !["trigger", "function", "endpoint"].includes(b.purpose) &&
            (b.purpose !== "image" || !b.is_exclusive) &&
            (!["storage", "artifact"].includes(b.purpose) || ["legacy", "platform"].includes(b.manager)),
        ),
    );
    if (r.databasePin)
      check(
        uninstallId &&
          ["database", "schema"].every((p) => r.bindings.some((b) => b.purpose === p)) &&
          [r.role, r.reader].every((name) =>
            r.bindings.some((b) => b.purpose === "role" && b.external_id === r.databasePin!.instance + "/" + name),
          ),
      );
    return { r, slug: app.slug, uninstallId };
  });
}

export function purgeQueue(db: any, remove?: PurgeRepository) {
  const rpc = (p_action: string, p_input: object) => lifecycleRpc(db, "environment_purge", { p_action, p_input });
  return {
    async claimPurge(deadline: number, limit: number) {
      const jobs: PurgeJob[] = [];
      const ids = new Set(
        (process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS ?? "")
          .toLowerCase()
          .split(",")
          .map((id) => id.trim()),
      );
      const apps = [...ids].filter((id) => uuid.test(id));
      let candidates = apps;
      if (apps.length > 1) {
        try {
          candidates = await rpc("list", { apps });
          check(Array.isArray(candidates));
        } catch {
          console.warn("Could not list environment purges");
          return jobs;
        }
      }
      for (const appId of new Set(candidates)) {
        if (Date.now() >= deadline || jobs.length >= limit) break;
        if (!ids.has(appId) || !uuid.test(appId)) continue;
        try {
          const job = await rpc("claim", { appId });
          if (job) {
            check(job.appId === appId);
            jobs.push(job);
          }
        } catch {
          console.warn("Could not verify environment purge batch", appId);
        }
      }
      return jobs;
    },
    async runPurge(job: PurgeJob, deadline: number) {
      const { appId, environmentId, batchId, owner, operationId } = job;
      const lease = { appId, environmentId, batchId, owner, operationId };
      let step: Step | "finish" | undefined;
      try {
        const targets = resolveJob(job);
        for (const current of steps) {
          if (job.steps[current]) continue;
          step = current;
          const input = { ...lease, step };
          if (deadline - Date.now() < 1500) {
            await rpc("yield", input);
            return "retry";
          }
          check((await rpc("start", input)) === true);
          const signal = AbortSignal.timeout(Math.max(1, Math.min(20000, deadline - Date.now())));
          const verify = step === "verify";
          if ((step === "identity" || verify) && job.oauth) await retireOAuth(job.oauth, signal, verify);
          for (const { r, slug, uninstallId } of targets) {
            signal.throwIfAborted();
            if ((step === "database" || verify) && r.databasePin)
              await purgeEnvironmentDatabase(
                { appId, orgId: r.orgId, slug, resources: r },
                infraEnv(r.infraProfile),
                uninstallId!,
                verify,
              );
            if ((step === "objects" || verify) && (await objects(r, signal, verify)) === "more") {
              check((await rpc("page", input)) === true);
              return "retry";
            }
          }
          if (step === "repository" || verify) await retireRepository(remove, job, targets[0].r.orgId, signal, verify);
          check((await rpc("complete", input)) === true);
        }
        step = "finish";
        check((await rpc("finish", lease)) === true);
        return "done";
      } catch (error: any) {
        const retained = [
          "ObjectLocked",
          "WORMProtected",
          "AccessDeniedByRetentionPolicy",
          "InvalidObjectState",
        ].includes(error?.code ?? error?.name);
        if (step) await rpc(retained ? "retained" : "failed", { ...lease, step }).catch(() => {});
        else await rpc("invalid", { ...lease, step: "manifest" }).catch(() => {});
        console.warn(
          "Environment purge incomplete",
          batchId,
          step ?? "manifest",
          !step ? "reconcile" : retained ? "retained" : "retry",
        );
        return "retry";
      }
    },
  };
}
