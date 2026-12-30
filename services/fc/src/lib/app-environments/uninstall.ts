import { withdrawalReady } from "../app-api/b1-withdrawal.js";
import { resumeEnvironmentRoles } from "../provisioning/app-database-retirement.js";
import { openScoped } from "../provisioning/environment-secrets.js";
import { lifecycleRpc } from "../app-lifecycle.js";
import { infraEnv } from "../app-platform/infra.js";
import { usesPrivateFcOrigin, appDeploymentOriginHost } from "../apps-origin-auth.js";
import { CleanupOutcomeUnknown, type AppUndeployDeps } from "../provisioning/app-undeploy.js";
import { uuid } from "./inventory.js";
import type { OperationFence } from "./operations.js";
import { environmentUnavailable } from "./resolve.js";
import { verifiedResources } from "./resources.js";

type Factory = AppUndeployDeps | ((profile: string | null) => AppUndeployDeps);

type Activation = Omit<OperationFence, "token"> & { activation: true };

/** The publishing request and heartbeat use the same restartable ACK path.
 * Never accept a credential, role, database or endpoint from the client. */
export async function activateEnvironmentLogin(db: any, fence: OperationFence | Activation) {
  const { appId, environmentId, generation, operationId, attemptId } = fence;
  if (!uuid.test(appId) || !uuid.test(environmentId) || !attemptId || !uuid.test(attemptId)) environmentUnavailable();
  const p_input = { appId, environmentId, generation, operationId, attemptId, activation: true };
  const rpc = (p_action: string) => lifecycleRpc(db, "environment_uninstall", { p_input, p_action });
  const result = await rpc("activate");
  const r = verifiedResources({ appId, environmentId, mode: "active" }, null, result?.resources, process.env);
  if (!r.databasePin || r.readerRevision !== operationId || r.generation !== generation || r.currentDeploymentId ||
      typeof r.initial !== "boolean" || (!r.initial && r.functionNamingMode !== "environment_code") ||
      ![r.role, r.reader].every(name => r.bindings.some(b => b.purpose === "role" && b.external_id === r.databasePin!.instance + "/" + name)) ||
      !r.functionId || !uuid.test(result.restore) || result.credential?.encryption_version !== 2 ||
      result.credential?.credential_revision !== 1) environmentUnavailable();
  const password = openScoped({ appId, appEnvironmentId: environmentId, kind: "database_password" }, result.credential);
  await resumeEnvironmentRoles({ appId, orgId: r.orgId, resources: r, slug: result.resources.app.slug },
    infraEnv(r.infraProfile), result.restore, password);
  if (await rpc("activated") !== true) environmentUnavailable();
}

// The heartbeat constructs a new queue each tick. A cursor is only a
// scheduling hint. Every claim must still prove its exact fence.
let afterApp: string | null = null;
export function environmentQueue(db: any) {
  return {
    async list() {
      const rows = await lifecycleRpc(db, "environment_maintenance", { p_action: "uninstall", p_after: afterApp });
      if (!Array.isArray(rows) || rows.length > 4 ||
          rows.some(row => !uuid.test(row?.appId) || row.appId !== rows[0].appId)) environmentUnavailable();
      afterApp = rows[0]?.appId ?? null;
      return rows as Array<OperationFence | Activation>;
    },
    async uninstallEnvironment(fence: OperationFence | Activation, factory: Factory, deadline: number) {
      if ("activation" in fence) {
        await activateEnvironmentLogin(db, fence);
        return "activated";
      }
      const { appId, environmentId, operationId, generation } = fence;
      if (!uuid.test(appId) || !uuid.test(environmentId) || !uuid.test(operationId) || fence.token !== null || fence.attemptId !== null) environmentUnavailable();
      if ((process.env.APP_API_B1_ENABLED !== undefined || process.env.APP_API_B1_DATABASE_URL !== undefined) &&
          !await withdrawalReady(fence, (name, args) => lifecycleRpc(db, name, args))) return "pending";
      const mode = await lifecycleRpc(db, "read_fc_mode", { p_app: appId, p_environment: environmentId });
      const managed = mode === "stable";
      if (managed ? !usesPrivateFcOrigin() || process.env.APPS_FC_SINGLE_WRITER !== "true" : mode !== "legacy")
        environmentUnavailable();
      const rpc = (p_action: string,p_input: object) => lifecycleRpc(db, managed ? "fc_uninstall" : "environment_uninstall", {p_action,p_input});
      const work = await rpc("claim", fence);
      if (!work) return "pending";
      const { lease, resources, steps, endpoint } = work;
      const r = verifiedResources({ appId, environmentId, mode: "active" }, null, resources, process.env);
      if (lease?.operationId !== operationId || lease.appId !== appId || lease.environmentId !== environmentId ||
          lease.generation !== generation || !uuid.test(lease.owner) || r.generation !== generation || !r.functionId ||
          !r.bindings.some(b => b.purpose === "trigger" && b.is_exclusive && b.external_id) ||
          !r.currentDeploymentId || typeof r.initial !== "boolean" || (!r.initial && r.functionNamingMode !== "environment_code") ||
          r.bindings.some(b => ["function","trigger","endpoint","function_address","role","schema","database"].includes(b.purpose) && !b.is_exclusive))
        environmentUnavailable();
      if (r.databasePin && ![r.role, r.reader].every(name =>
        r.bindings.some(b => b.purpose === "role" && b.external_id === r.databasePin!.instance + "/" + name)))
        environmentUnavailable();
      const deps = typeof factory === "function" ? factory(r.infraProfile) : factory;
      const trigger = r.bindings.find(b => b.purpose === "trigger");
      const inventory = work.inventory;
      const t = inventory?.target;
      if (managed !== (trigger?.evidence?.version === "stable") || (managed && (!deps.cleanupManaged ||
          t?.appId !== appId || t.environmentId !== environmentId || t.accountId !== r.account || t.region !== r.region ||
          t.functionName !== r.functionName || t.functionId !== r.functionId || inventory.generation !== generation ||
          inventory.serving !== trigger?.evidence?.stableVersionId || inventory.triggerId !== trigger.external_id))) environmentUnavailable();
      const { slug, app_code: appCode } = resources.app;
      const origin = appDeploymentOriginHost({ appId, slug, appCode, functionNamingMode: r.functionNamingMode,
        environmentCode: r.environmentCode }, endpoint, infraEnv(r.infraProfile));
      const bound = r.bindings.find(b => b.purpose === "endpoint");
      if (bound && bound.external_id !== origin && bound.external_id !== new URL(endpoint).hostname) environmentUnavailable();

      // No app-wide archive, identity or domain teardown here. Every external
      // write is bracketed by an owner CAS. Lost replies keep inFlight set.
      for (const step of ["database","httpTrigger","originDomain","aliases","versions","function"] as const) {
        if ((step === "database" && !r.databasePin) || steps[step]?.status === "succeeded") continue;
        const maxMs = deps.callTimeoutMs ?? 20_000;
        if (Date.now() + maxMs > deadline) {
          await rpc("yield", lease);
          return "pending";
        }
        const request = { ...lease, step };
        await rpc("start", request);
        const controller = new AbortController();
        let dispatched = false;
        let confirmedVersion: string | undefined;
        const run = async () => {
          const beforeDelete = () => { controller.signal.throwIfAborted(); dispatched = true; };
          if (managed && (step === "httpTrigger" || step === "database")) {
            await deps.cleanupManaged!(inventory, "before", controller.signal, beforeDelete);
            controller.signal.throwIfAborted();
          }
          if (step === "database") {
            if (!deps.suspendDatabase) environmentUnavailable();
            // The local DB adapter retries a committed NOLOGIN only after
            // verifying the same durable marker and role ownership.
            return deps.suspendDatabase(r, slug, operationId);
          }
          if (step === "aliases" || step === "versions") {
            if (managed) {
              const removed = await deps.cleanupManaged!(inventory, step, controller.signal, beforeDelete);
              if (step === "versions" && removed) confirmedVersion = removed;
              return;
            }
            if (!deps.deleteChildren) environmentUnavailable();
            return deps.deleteChildren(r, step, controller.signal, () => { dispatched = true; });
          }
          // Managed private triggers have no origin domain. The provider
          // inspection above rejects any route pointing at this function.
          if (managed && step === "originDomain") return;
          const target = step === "originDomain" ? origin : r.functionName;
          if (!target) return;
          const remove = step === "function" ? deps.deleteFunction :
            step === "originDomain" ? deps.deleteCustomDomain : deps.deleteHttpTrigger;
          if (!remove || !deps.verifyRemoval) environmentUnavailable();
          if (!await deps.verifyRemoval(r, step, target)) return;
          if (managed && step === "function") await deps.cleanupManaged!(inventory,"function",controller.signal,beforeDelete);
          controller.signal.throwIfAborted();
          dispatched = true;
          await remove(target);
          // The legacy adapter accepts a generic 404. Only an authoritative
          // read of this exact binding can confirm absence for B1.
          try {
            if (await deps.verifyRemoval(r, step, target)) throw new CleanupOutcomeUnknown();
          } catch { throw new CleanupOutcomeUnknown(); }
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([run(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => { reject(new CleanupOutcomeUnknown()); controller.abort(); }, maxMs);
          })]);
        } catch (error: any) {
          // A generic SDK error can arrive after the provider accepted a
          // delete. Retry only a known rejection or a failed pre-write check.
          const denied = error?.statusCode === 403 && ["AccessDenied", "Forbidden"].includes(error?.code);
          const unknown = dispatched ? !denied : step === "database" && error instanceof CleanupOutcomeUnknown;
          await rpc(unknown ? "unknown" : "failed", request);
          return "pending";
        } finally { clearTimeout(timer); }
        if (confirmedVersion) {
          // Page completion and lease release commit together. The next
          // heartbeat must re-claim and inspect the remaining inventory.
          await rpc("page", { ...request, versionId: confirmedVersion });
          return "pending";
        }
        await rpc("complete", request);
      }
      await rpc("finish", lease);
      return "offline";
    },
  };
}
