import { promotionApply } from "./request-apply.js";
import { promotionSession } from "./promotion-session.js";
import { uuid } from "./inventory.js";
import { isBindingRevision } from "./access.js";
import { appChangeRequest } from "./requests.js";
import { deploymentHistory } from "./releases.js";
import { appWorkBinding } from "./work-session.js";
import { ApiError } from "../http-utils.js";
import type { AppEnvironmentMode, EnvironmentManagementRepository } from "../repository-contract.js";
import type { TeamCluForge } from "../teamclu-apps/forge.js";
import { resolveBuildSource, listEnvironmentBranches } from "./build-source.js";
import { environmentUnavailable } from "./resolve.js";
import { bindDefaultBranch } from "./default-branch.js";

// "pilot" is the existing client protocol for a selectable single environment.
// Sticky activation must never restore implicit targeting.
export function appEnvironmentMode(enabledAt: string | null | undefined, selectable: boolean): AppEnvironmentMode {
  if (enabledAt != null) return "multi";
  return selectable ? "pilot" : "legacy";
}

export function makeEnvironmentManagementRepo({ getCurrentUser, serviceRoleClient, forge, promotionForge }: {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
  promotionForge?: typeof import("../app-platform/deps.js").createPromotionForge;
  forge: Pick<TeamCluForge, "environmentBranches">;
}): EnvironmentManagementRepository {
  async function actor() {
    const identity = await getCurrentUser();
    const userId = identity?.data?.user?.id;
    if (identity?.error || !userId) throw new ApiError(401, "unauthorized", "Verified user required");
    return {userId, service:await serviceRoleClient("manage app environments"), forge};
  }
  return {
    async listAppRequestTargets(appId) {
      const {userId, service} = await actor();
      const {data,error} = await service.rpc("app_change_request", {
        p_action:"targets",p_payload:{appId,userId},
      });
      if (error?.code === "PT403" || error?.code === "PT404") {
        throw new ApiError(404,"not_found","Application unavailable");
      }
      if (error || !Array.isArray(data?.items)) environmentUnavailable();
      return {items:data.items.map(row => {
        if (typeof row?.appEnvironmentId !== "string" || !uuid.test(row.appEnvironmentId) ||
            typeof row.name !== "string" || !isBindingRevision(row.bindingRevision)) environmentUnavailable();
        return {appEnvironmentId:row.appEnvironmentId,name:row.name,bindingRevision:row.bindingRevision};
      })};
    },
    async promotionSession(input) { return promotionSession(await actor(),input,this[promotionApply]?.bind(this)); },
    async appChangeRequest(input) { return appChangeRequest(await actor(),input,promotionForge); },
    async environmentVariableCopy(appId, sourceId, write) {
      const {userId, service} = await actor();
      const {data, error} = await service.rpc("copy_environment_variable", {
        p_user: userId, p_app: appId, p_source: sourceId,
        p_target: write?.destinationId ?? null, p_key: write?.key ?? null, p_version: write?.version ?? null,
      });
      if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Variable access denied");
      if (error?.code === "PT404") throw new ApiError(404, "not_found", "Environment unavailable");
      if (["PT409","55000","55P03","40001"].includes(error?.code)) {
        throw new ApiError(409, "app_environment_conflict", "Variable copy conflict");
      }
      if (error || (write ? data?.copied !== true : !Array.isArray(data?.items))) environmentUnavailable();
      if (write) return {copied: true as const};
      return {items: data.items.map(({key, version}: {key: string; version: string}) => ({key, version}))};
    },
    async appWorkBinding(appId, sessionId, target) {
      return appWorkBinding(await actor(), appId, sessionId, target);
    },
    async listEnvironmentDeployments(target, limit, cursor) {
      const {userId, service} = await actor();
      return deploymentHistory(service, userId, target, limit, cursor);
    },
    async listEnvironmentRecycleBin(appId) {
      const {userId, service} = await actor();
      const {data, error} = await service.rpc("environment_recycle_bin", {p_user:userId, p_app:appId});
      if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Direct application admin required");
      if (error?.code === "PT404") throw new ApiError(404, "not_found", "App environment not found");
      if (error || !Array.isArray(data?.items) || typeof data.atCapacity !== "boolean") environmentUnavailable();
      return data;
    },
    async listEnvironmentBranches(appId, cursor) {
      return listEnvironmentBranches(appId, await actor(), cursor);
    },
    async resolveBuildSource(target) {
      return resolveBuildSource(target, await actor());
    },
    async manageAppEnvironment({ appId, operation, input }) {
      const {userId, service} = await actor();
      const procedure = operation === "patch" && input.branch ? "manage_app_environment_branch" : "manage_app_environment";
      async function rpc(action: string, payload: object) {
        const { data, error } = await service.rpc(procedure, {
          p_caller_user_id: userId, p_app_id: appId, p_operation: action, p_input: payload,
        });
        if (error?.code === "PT400") throw new ApiError(400, "validation_failed", "Invalid environment request");
        if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Direct application admin required");
        if (error?.code === "PT404") throw new ApiError(404, "not_found", "App environment not found");
        if (error?.code === "PT409" || error?.code === "55P03") {
          throw new ApiError(409, "app_environment_conflict", "Conflicting environment operation");
        }
        if (error || !data) environmentUnavailable();
        return data;
      }
      if (operation === "list") {
        const page = await rpc(operation, input);
        if (!await bindDefaultBranch(appId, page, { userId, service, forge })) return page;
        // Read again as the caller, whose view may differ from the writer's.
        try { return await rpc(operation, input); }
        catch (error) {
          if (error instanceof ApiError && error.statusCode < 500) throw error;
          return page;
        }
      }
      const registering = operation === "reserve";
      if (!registering && !(operation === "patch" && input.branch)) return rpc(operation, input);
      const work = await rpc(registering ? "reserve" : "inspect", input);
      if (registering && work.lifecycle) return work;
      const { branch, createFromSha } = input;
      const ticket = { appEnvironmentId: work.appEnvironmentId, idempotencyKey: work.idempotencyKey };
      let state = work.state;
      let posting = false;
      try {
        if (!work.remote?.remoteUrl || !forge.environmentBranches) environmentUnavailable();
        const git = await forge.environmentBranches({
          id: appId, git_remote_url: work.remote.remoteUrl, git_auth_kind: work.remote.authKind,
        });
        if (!registering && !git.repositoryId) environmentUnavailable();
        const repositoryId = registering ? null : await git.repositoryId();
        const head = await git.head(branch);
        if (!registering && repositoryId !== await git.repositoryId()) {
          throw new ApiError(409, "app_environment_conflict", "Repository identity changed");
        }
        if (!createFromSha) {
          if (!head) throw new ApiError(409, "branch_missing", "Select an existing branch");
        } else if (state === "sending") {
          // A previous POST may have succeeded. Never reissue or overwrite it.
          if (head !== createFromSha) environmentUnavailable();
        } else {
          if (head) throw new ApiError(409, "branch_exists", "Explicitly select the existing branch");
          const claim = await rpc("claim", ticket);
          if (!claim.claimed) environmentUnavailable();
          state = "sending";
          posting = true;
          await git.create(branch, createFromSha);
          posting = false;
          if (await git.head(branch) !== createFromSha) environmentUnavailable();
        }
      } catch (error) {
        // A failed read cannot have written Git. SQL compares both the
        // reservation ID and state in case another worker has since claimed it.
        // Only a definitive rejection of our own POST can release sending.
        const rejected = error instanceof ApiError && error.statusCode < 500;
        if (registering && (state === "pending" || (posting && rejected))) {
          // A denied pre-read can be retried after credentials are restored.
          const deniedRead = state === "pending" && error instanceof ApiError && error.statusCode === 403;
          await rpc("cancel", { ...ticket, state, retryable: !rejected || deniedRead });
        }
        if (rejected) throw error;
        environmentUnavailable();
      }
      return registering ? rpc("finish", ticket) : rpc("patch", { ...input, ...work });
    },
  };
}
