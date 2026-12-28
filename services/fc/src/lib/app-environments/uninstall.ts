import { lifecycleRpc } from "../app-lifecycle.js";
import { infraEnv } from "../app-platform/infra.js";
import { appDeploymentOriginHost } from "../apps-origin-auth.js";
import { CleanupOutcomeUnknown, type AppUndeployDeps } from "../provisioning/app-undeploy.js";
import { environmentPilotEnabled } from "./access.js";
import { uuid } from "./inventory.js";
import type { OperationFence } from "./operations.js";
import { environmentUnavailable } from "./resolve.js";
import { verifiedResources } from "./resources.js";

type Factory = AppUndeployDeps | ((profile: string | null) => AppUndeployDeps);

export function environmentQueue(db: any) {
  const rpc = (p_action: string, p_input: object) => lifecycleRpc(db, "environment_uninstall", { p_action, p_input });
  return {
    async list() {
      const apps = (process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS ?? "").toLowerCase().split(",")
        .map(id => id.trim()).filter(id => uuid.test(id));
      return apps.length ? await rpc("list", { apps }) as OperationFence[] : [];
    },
    async uninstallEnvironment(fence: OperationFence, factory: Factory, deadline: number) {
      const { appId, environmentId, operationId, generation } = fence;
      if (!environmentPilotEnabled(appId) || !uuid.test(operationId) || fence.token !== null || fence.attemptId !== null) environmentUnavailable();
      const work = await rpc("claim", fence);
      if (!work) return "pending";
      const { lease, resources, steps, endpoint } = work;
      const r = verifiedResources({ appId, environmentId, mode: "active" }, null, resources, process.env);
      if (lease?.operationId !== operationId || lease.appId !== appId || lease.environmentId !== environmentId ||
          lease.generation !== generation || !uuid.test(lease.owner) || r.generation !== generation || !r.functionId ||
          !r.currentDeploymentId || typeof r.initial !== "boolean" || (!r.initial && r.functionNamingMode !== "environment_code") ||
          r.bindings.some(b => ["function","trigger","endpoint","function_address","role","schema","database"].includes(b.purpose) && !b.is_exclusive))
        environmentUnavailable();
      if (r.databasePin && ![r.role, r.reader].every(name =>
        r.bindings.some(b => b.purpose === "role" && b.external_id === r.databasePin!.instance + "/" + name)))
        environmentUnavailable();
      const deps = typeof factory === "function" ? factory(r.infraProfile) : factory;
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
        const run = async () => {
          if (step === "database") {
            if (!deps.suspendDatabase) environmentUnavailable();
            return deps.suspendDatabase(r, slug, operationId);
          }
          if (step === "aliases" || step === "versions") {
            if (!deps.deleteChildren) environmentUnavailable();
            return deps.deleteChildren(r, step, controller.signal);
          }
          const target = step === "originDomain" ? origin : r.functionName;
          if (!target) return;
          const remove = step === "function" ? deps.deleteFunction :
            step === "originDomain" ? deps.deleteCustomDomain : deps.deleteHttpTrigger;
          if (!remove || !deps.verifyRemoval) environmentUnavailable();
          if (!await deps.verifyRemoval(r, step, target)) return;
          controller.signal.throwIfAborted();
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
          const unknown = error instanceof CleanupOutcomeUnknown || /timeout|timedout|econn|epipe|socket/i.test(error?.code ?? "")
            || error?.statusCode >= 500;
          await rpc(unknown ? "unknown" : "failed", request);
          return "pending";
        } finally { clearTimeout(timer); }
        await rpc("complete", request);
      }
      await rpc("finish", lease);
      return "offline";
    },
  };
}
