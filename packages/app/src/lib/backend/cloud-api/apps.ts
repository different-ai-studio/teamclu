import { requestForTarget } from "@/lib/apps/environment-request";
import { appEnvironmentQuery, environmentMode, isUuid, readEnvironmentPage, type AppTarget, type EnvironmentPage } from "@/lib/apps/environment-target";
import { createInternalApi } from "./internal-api";
import type {
  AppsBackend,
  WorkBinding,
  EnvironmentBranchPage,
  EnvironmentRequestPage,
  RequestTarget,
  EnvironmentDeploymentPage,
  EnvironmentRollbackPreview,
  EnvironmentRollbackReceipt,
  EnvironmentRecycleBin,
  AppCopyTargetsPage,
  AppCopyJob,
  AppUndeployResult,
  AppAuthInfo,
  AppFilesPage,
  AppFilesQuery,
  AppStorageUsage,
  AppRow,
  AppListItem,
  AppDataRowsPage,
  AppDataRowsQuery,
  AppDataTable,
  AppDataTableDetails,
  AppDataSqlResult,
  AppLogEntry,
  AppLogsQuery,
  AppLogsResult,
  AppFcPage,
  AppRdsObservability,
  AppSessionRow,
  AppMainSessionRow,
  AppGitCredential,
  AppGitHead,
  AppMembership,
  AppEnvironmentPermission,
  AppMemberAccessRow,
  AppPermissionLevel,
  AppCustomDomain,
  AppEnvList,
  AppEnvVar,
  AppCronJob,
  AppCronJobInput,
  AppCronRun,
  AppCronRunOutcome,
  GitTokenGrant,
} from "@/lib/backend/types";
import { CloudApiError, type CloudApiClient } from "@/lib/backend/cloud-api/http";

type Page<T> = { items: T[]; nextCursor?: string | null };

/** The server's maximum `limit` for GET /v1/apps. */
const APP_PAGE_SIZE = 100;
/** A guard against a cursor that never ends, not a size anyone should reach. */
const MAX_APP_PAGES = 50;

function environmentPath(target: AppTarget) {
  // Validate both UUIDs before constructing a destructive path.
  appEnvironmentQuery(target);
  return `/v1/apps/${target.appId}/environments/${target.appEnvironmentId}`;
}

function rollbackPath(target: AppTarget, deploymentId: string) {
  if (!isUuid(deploymentId)) throw new Error("Invalid deployment target");
  return environmentPath(target) + "/deployments/" + deploymentId + "/rollback";
}

function workPath(appId: string, sessionId: string) {
  return `/v1/apps/${encodeURIComponent(appId)}/sessions/${encodeURIComponent(sessionId)}/work-binding`;
}

function verifiedBinding(appId: string, sessionId: string, row: WorkBinding) {
  if (row?.appId !== appId || row.sessionId !== sessionId ||
      typeof row.repositoryId !== "string" || !row.repositoryId || typeof row.branch !== "string" || !row.branch ||
      typeof row.bindingRevision !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(row.bindingRevision) ||
      BigInt(row.bindingRevision) > 9223372036854775807n) {
    throw new Error("Unverified work binding");
  }
  appEnvironmentQuery(row);
  return row;
}

function verifiedCopy(target: string | AppTarget, job: AppCopyJob) {
  if (typeof target !== "string" && job?.source?.appEnvironmentId !== target.appEnvironmentId) {
    throw new CloudApiError(409, "app_environment_unverified", "Cannot verify copy source", null);
  }
  return job;
}

export function createAppsModule(client: CloudApiClient): AppsBackend {
  return {
    internalApi: createInternalApi(client),
    async listAppViews(appId: string) {
      const res = await client.get<{ items?: import("../types").AppViewRecord[] }>(
        `/v1/apps/${encodeURIComponent(appId)}/views`,
      );
      return Array.isArray(res?.items) ? res.items : [];
    },
    async setAppViewEnabled(appId: string, viewId: string, enabled: boolean) {
      return client.patch<import("../types").AppViewRecord>(
        `/v1/apps/${encodeURIComponent(appId)}/views/${encodeURIComponent(viewId)}`,
        { enabled },
      );
    },
    async createViewEmbedToken(appId: string, viewId: string) {
      return client.post<{ token: string; expiresAt: string; appId: string; viewId: string }>(
        `/v1/apps/${encodeURIComponent(appId)}/views/${encodeURIComponent(viewId)}/embed-token`,
        {},
      );
    },
    async listAppCopyTargets(appId, cursor) {
      const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      return client.get<AppCopyTargetsPage>(`/v1/apps/${encodeURIComponent(appId)}/copy-targets${suffix}`);
    },
    async startAppCopy(target, input, idempotencyKey) {
      return verifiedCopy(target, await client.post<AppCopyJob>(requestForTarget(target, "/copies"), input, { idempotencyKey }));
    },
    async getAppCopy(target, jobId) {
      // The job ID already pins the source. Check the returned proof on every poll.
      const appId = typeof target === "string" ? target : target.appId;
      const job = await client.get<AppCopyJob>(`/v1/apps/${encodeURIComponent(appId)}/copies/${encodeURIComponent(jobId)}`);
      if (job?.id !== jobId) throw new Error("Unverified copy job");
      return verifiedCopy(target, job);
    },
    async confirmAppCopyDeployment(target) {
      return client.patch<AppRow>(requestForTarget(target, ""), { copyDeploymentConfirmed: true });
    },
    async getAppAuthInfo(target) {
      return client.get<AppAuthInfo>(requestForTarget(target, "/auth-info"));
    },

    async listApps(teamId) {
      // Every page, not the first: the app list, the sidebar's 本机 / 我的 /
      // 受邀 and every "is this app here" check treat this as the whole team.
      // 100 is the server's page cap, not a bound on a team. A server from
      // before paging sends no `nextCursor`, which ends the loop after one.
      const out: AppListItem[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_APP_PAGES; page += 1) {
        const params = new URLSearchParams({ teamId, limit: String(APP_PAGE_SIZE) });
        if (cursor) params.set("cursor", cursor);
        const res: Page<AppListItem> = await client.get<Page<AppListItem>>(`/v1/apps?${params}`);
        for (const row of res.items) {
          if (row.environmentMode === "legacy" || row.environmentMode === "pilot") {
            out.push(row);
          } else {
            const { id, teamId, name, slug, type, createdAt, updatedAt, multiEnvironmentEnabledAt,
              workspaceId, visibility, createdByActorId,
              relationship, invitedByActorId, environmentCapabilities } = row;
            out.push({ id, teamId, name, slug, type, createdAt, updatedAt, multiEnvironmentEnabledAt,
              workspaceId, visibility, createdByActorId,
              relationship, invitedByActorId, environmentCapabilities, environmentMode: row.environmentMode === "multi" ? "multi" : "unknown" });
          }
        }
        cursor = res.nextCursor ?? null;
        if (!cursor) return out;
      }
      console.warn(`[cloud-api] apps: stopped after ${MAX_APP_PAGES} pages`);
      return out;
    },
    async listRequestTargets(appId) {
      if (!isUuid(appId)) throw new Error("Invalid application");
      const page = await client.get<Page<RequestTarget>>(`/v1/apps/${appId}/request-targets`);
      if (!Array.isArray(page?.items) || new Set(page.items.map(row => row?.appEnvironmentId)).size !== page.items.length ||
          page.items.some(row => !isUuid(row?.appEnvironmentId) || typeof row.name !== "string" ||
            typeof row.bindingRevision !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(row.bindingRevision))) {
        throw new Error("Unverified request targets");
      }
      return page.items.map(({ appEnvironmentId, name, bindingRevision }) => ({ appEnvironmentId, name, bindingRevision }));
    },
    async listEnvironmentRequests(target) {
      const page = await client.get<EnvironmentRequestPage>(environmentPath(target) + "/requests");
      const policy = page?.policy;
      if (!isUuid(page?.viewerActorId) || !Array.isArray(page.items) ||
          !["direct", "promotion_only", "approval_required"].includes(policy?.mode) ||
          typeof policy.protected !== "boolean" || !Number.isSafeInteger(policy.revision) || policy.revision < 0 ||
          typeof page.canApprove !== "boolean" || typeof page.canExecute !== "boolean" ||
          !Array.isArray(page.submitSourceEnvironmentIds) || !page.submitSourceEnvironmentIds.every(isUuid) ||
          !Array.isArray(policy.sourceEnvironmentIds) || !policy.sourceEnvironmentIds.every(isUuid) ||
          page.items.some(row => row?.appId !== target.appId || row.appEnvironmentId !== target.appEnvironmentId ||
            !isUuid(row.id) || !isUuid(row.actorId) ||
            (row.kind === "promotion" && row.releaseId != null && !isUuid(row.releaseId)) || !row.snapshot || typeof row.markdown !== "string" ||
            !["promotion", "configuration", "uninstall"].includes(row.kind) ||
            !["pending", "rejected", "cancelled", "ready", "running", "released", "incomplete"].includes(row.state))) {
        throw new Error("Unverified environment requests");
      }
      return page;
    },
    async submitEnvironmentRequest(target, { kind, sourceEnvironmentId, releaseId, markdown, idempotencyKey }) {
      if (!isUuid(sourceEnvironmentId) || !isUuid(releaseId) || sourceEnvironmentId === target.appEnvironmentId) {
        throw new Error("Invalid promotion source");
      }
      await client.post(environmentPath(target) + "/requests", { kind, sourceEnvironmentId, releaseId, markdown, idempotencyKey });
    },
    async decideEnvironmentRequest(target, requestId, { decision, reason }) {
      if (!isUuid(requestId)) throw new Error("Invalid environment request");
      const result = await client.post<{prCleanupPending?: boolean}>(
        environmentPath(target) + "/requests/" + requestId + "/decision", { decision, reason });
      return { prCleanupPending: result?.prCleanupPending === true };
    },
    async setEnvironmentPolicy(target, { mode, sourceEnvironmentIds, expectedRevision }) {
      await client.put(environmentPath(target) + "/requests/policy", { mode, sourceEnvironmentIds, expectedRevision });
    },
    async listAppEnvironments(appId) {
      const page = await client.get<EnvironmentPage & { appId: string }>(
        `/v1/apps/${encodeURIComponent(appId)}/environments`,
      );
      return readEnvironmentPage(appId, page);
    },
    async previewEnvironmentRollback(target, deploymentId) {
      const preview = await client.post<EnvironmentRollbackPreview>(rollbackPath(target, deploymentId) + "-preview", {});
      if (!isUuid(preview?.expectedServingId) || typeof preview.expectedGeneration !== "string" ||
          !/^\d+$/.test(preview.expectedGeneration) || typeof preview.previewDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(preview.previewDigest) || !Array.isArray(preview.reasonCodes) ||
          preview.reasonCodes.some(code => typeof code !== "string") ||
          preview.allowed !== (preview.reasonCodes.length === 0) ||
          (preview.allowed && (preview.recommendation || preview.expectedServingId === deploymentId))) {
        throw new Error("Unverified rollback preview");
      }
      return preview;
    },
    async rollbackEnvironmentDeployment(target, confirmation) {
      const { deploymentId, expectedGeneration, expectedServingId, previewDigest, requestId, reason } = confirmation;
      const result = await client.post<EnvironmentRollbackReceipt>(rollbackPath(target, deploymentId), {
        expectedGeneration, expectedServingId, previewDigest, requestId, reason,
      });
      const numericVersion = (value: unknown) => typeof value === "string" && /^[1-9][0-9]*$/.test(value);
      if (result?.servingDeploymentId !== deploymentId || !isUuid(result.operationId) ||
          !numericVersion(result.from) || !numericVersion(result.to) || result.from === result.to ||
          result.generation !== String(BigInt(expectedGeneration) + 1n) ||
          typeof result.observedAt !== "string" || !Number.isFinite(Date.parse(result.observedAt))) {
        throw new Error("Unverified rollback receipt");
      }
      return result;
    },
    async listEnvironmentDeployments(target, cursor) {
      const suffix = cursor === undefined ? "" : "?cursor=" + encodeURIComponent(cursor);
      const page = await client.get<EnvironmentDeploymentPage>(environmentPath(target) + "/deployments" + suffix);
      const {appEnvironmentId} = target;
      if (page?.appId !== target.appId || page.appEnvironmentId !== appEnvironmentId ||
          typeof page.name !== "string" || typeof page.bindingRevision !== "string" ||
          !(page.branch === null || typeof page.branch === "string") ||
          !Array.isArray(page.items) || page.items.length > 100 ||
          (page.servingAttempt !== null && (page.servingAttempt?.appEnvironmentId !== appEnvironmentId ||
            page.servingAttempt.serving !== true || page.servingAttempt.status !== "succeeded")) ||
          page.items.some(item => item?.appEnvironmentId !== appEnvironmentId ||
            item.serving !== (item.attemptId === page.servingAttempt?.attemptId)) ||
          (page.nextCursor !== null && (!page.nextCursor || page.nextCursor === cursor ||
            page.nextCursor !== page.items[page.items.length - 1]?.attemptId))) {
        throw new Error("Unverified deployment history");
      }
      return page;
    },
    async listEnvironmentBranches(appId, cursor) {
      const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      return client.get<EnvironmentBranchPage>(`/v1/apps/${encodeURIComponent(appId)}/environment-branches${suffix}`);
    },
    async listEnvironmentRecycleBin(appId) {
      const result = await client.get<EnvironmentRecycleBin & { appId: string }>(
        `/v1/apps/${encodeURIComponent(appId)}/environment-recycle-bin`,
      );
      if (result?.appId !== appId || !Array.isArray(result.items) || typeof result.atCapacity !== "boolean") {
        throw new Error("Unverified environment recycle bin");
      }
      const items = result.items.map(({ appEnvironmentId, name, purgeAfter, restorable }) => {
        appEnvironmentQuery({ appId, appEnvironmentId });
        if (typeof name !== "string" || typeof purgeAfter !== "string" ||
            !Number.isFinite(Date.parse(purgeAfter)) || typeof restorable !== "boolean") {
          throw new Error("Invalid recycled environment");
        }
        return { appEnvironmentId, name, purgeAfter, restorable };
      });
      return { items, atCapacity: result.atCapacity };
    },
    async listVariableCopyCandidates(source) {
      const result = await client.get<{ items: {key: string; version: string}[] }>(
        environmentPath(source) + "/variable-copy-candidates",
      );
      return result.items.map(({key, version}) => ({key, version}));
    },
    async copyEnvironmentVariable(destination, { sourceAppEnvironmentId, key, version }) {
      appEnvironmentQuery({ appId: destination.appId, appEnvironmentId: sourceAppEnvironmentId });
      const result = await client.post<{copied: true}>(
        environmentPath(destination) + "/env/" + encodeURIComponent(key) + "/copy",
        { sourceAppEnvironmentId, version },
      );
      if (result?.copied !== true) throw new Error("Unverified variable copy");
    },
    async createEnvironment(appId, input) {
      const row = await client.post<{ appEnvironmentId: string }>(`/v1/apps/${encodeURIComponent(appId)}/environments`, input);
      const target = { appId, appEnvironmentId: row.appEnvironmentId };
      appEnvironmentQuery(target);
      return target;
    },
    async patchEnvironment(target, patch) {
      await client.patch(environmentPath(target), patch);
    },
    async setEnvironmentDefaults(appId, patch) {
      await client.patch(`/v1/apps/${encodeURIComponent(appId)}/environment-defaults`, patch);
    },
    async recycleEnvironment(target) {
      await client.delete(environmentPath(target));
    },
    async restoreEnvironment(target) {
      await client.post(environmentPath(target) + "/restore", {});
    },
    async undeployEnvironment(target) {
      await client.post(requestForTarget(target, "/undeploy"), {});
    },
    async createApp(input) {
      return client.post<AppRow>("/v1/apps", input);
    },
    async getApp(appId, options) {
      const params = new URLSearchParams();
      if (options?.includeOriginSecurity === false) params.set("includeOriginSecurity", "false");
      const appEnvironmentId = options?.appEnvironmentId;
      const query = appEnvironmentId !== undefined
        ? appEnvironmentQuery({ appId, appEnvironmentId }, params)
        : params.size ? `?${params}` : "";
      try {
        const row = await client.get<AppRow>(`/v1/apps/${encodeURIComponent(appId)}${query}`);
        if (appEnvironmentId !== undefined &&
            (row?.id !== appId || row.appEnvironmentId !== appEnvironmentId || environmentMode(row.environmentMode) === "unknown")) {
          throw new CloudApiError(409, "app_environment_unverified", "Cannot verify app environment target", null);
        }
        return row;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async listAppSessions(appId) {
      const page = await client.get<Page<AppSessionRow>>(`/v1/apps/${encodeURIComponent(appId)}/sessions`);
      return page.items;
    },
    async getAppWorkBinding(appId, sessionId) {
      const row = await client.get<WorkBinding | null>(workPath(appId, sessionId));
      return row === null ? null : verifiedBinding(appId, sessionId, row);
    },
    async putAppWorkBinding(appId, sessionId, { appEnvironmentId, expectedBindingRevision }) {
      appEnvironmentQuery({ appId, appEnvironmentId });
      const row = await client.put<WorkBinding>(workPath(appId, sessionId), { appEnvironmentId, expectedBindingRevision });
      if (row?.appEnvironmentId !== appEnvironmentId || row.bindingRevision !== expectedBindingRevision) {
        throw new Error("Conflicting work binding");
      }
      return verifiedBinding(appId, sessionId, row);
    },
    async getAppMainSession(target) {
      try {
        return await client.get<AppMainSessionRow>(requestForTarget(target, "/agent"));
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async disableAppMainSession(target) {
      return client.delete<AppMainSessionRow>(requestForTarget(target, "/agent"));
    },
    async setAppServerActions(target, enabled) {
      return client.put<AppMainSessionRow>(
        requestForTarget(target, "/agent/server-actions"),
        { enabled },
      );
    },
    async updateAppProvisionStatus(appId, provisionStatus, provisionError) {
      try {
        const body: { provisionStatus: string; provisionError?: string } = { provisionStatus };
        if (provisionStatus === "error" && provisionError?.trim()) body.provisionError = provisionError.trim();
        return await client.patch<AppRow>(`/v1/apps/${encodeURIComponent(appId)}`, body);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async renameApp(appId, name) {
      try {
        return await client.patch<AppRow>(`/v1/apps/${encodeURIComponent(appId)}`, { name });
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async setAppVisibility(appId, visibility) {
      try {
        return await client.patch<AppRow>(`/v1/apps/${encodeURIComponent(appId)}`, { visibility });
      } catch (e) {
        // 404 is also what a non-creator gets: `apps_update_if_creator` matches
        // zero rows and the route cannot tell that apart from a missing app.
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async setAppType(appId, type) {
      try {
        return await client.patch<AppRow>(`/v1/apps/${encodeURIComponent(appId)}`, { type });
      } catch (e) {
        // Admin only, and a caller without admin gets the same 404 as a missing
        // app — the route will not say which.
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async getGitCredential(appId) {
      try {
        return await client.get<AppGitCredential>(`/v1/apps/${encodeURIComponent(appId)}/git-credential`);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async revokeGitCredential(appId, deployKeyId) {
      try {
        await client.delete<{ revoked: boolean }>(
          `/v1/apps/${encodeURIComponent(appId)}/git-credential/${encodeURIComponent(String(deployKeyId))}`,
        );
      } catch (e) {
        // Tidiness, not correctness — the operation this follows has already
        // finished, and the server sweeps expired keys anyway.
        console.warn("revokeGitCredential failed (non-fatal)", e);
      }
    },
    async setGitHttpsCredential(appId, input) {
      return client.put<AppRow>(`/v1/apps/${encodeURIComponent(appId)}/git-credential`, input);
    },
    async clearGitHttpsCredential(appId) {
      try {
        return await client.delete<AppRow>(`/v1/apps/${encodeURIComponent(appId)}/git-credential`);
      } catch (e) {
        // Also what a caller without admin gets — the route will not say which.
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async getGitHead(appId, opts) {
      // The compare costs the server an extra forge round trip, so it is asked
      // for rather than assumed — the deploy path wants only the sha.
      const params = new URLSearchParams(opts?.compare ? "compare=1" : "");
      const qs = opts?.appEnvironmentId !== undefined
        ? appEnvironmentQuery({ appId, appEnvironmentId: opts.appEnvironmentId }, params)
        : params.size ? `?${params}` : "";
      try {
        return await client.get<AppGitHead>(`/v1/apps/${encodeURIComponent(appId)}/git-head${qs}`);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async getAppMembership(appId) {
      try {
        return await client.get<AppMembership>(`/v1/apps/${encodeURIComponent(appId)}/membership`);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async mintGitToken() {
      return client.post<GitTokenGrant>("/v1/git/token", {});
    },
    async revokeGitTokens() {
      await client.post<unknown>("/v1/git/token/revoke", {});
    },
    async listAppAccess(appId) {
      try {
        const page = await client.get<Page<AppMemberAccessRow>>(
          `/v1/apps/${encodeURIComponent(appId)}/access`,
        );
        return page.items;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async listAppEnvironmentPermissions(appId) {
      const page = await client.get<Page<AppEnvironmentPermission>>(
        `/v1/apps/${encodeURIComponent(appId)}/environment-permissions`,
      );
      return page.items;
    },
    async setAppEnvironmentPermission(appId, appEnvironmentId, memberId, level, expectedRevision) {
      return client.put<{ bindingRevision: string }>(
        `/v1/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(appEnvironmentId)}/permissions/${encodeURIComponent(memberId)}`,
        { level, expectedRevision },
      );
    },
    async setAppAccess(appId, memberId, permissionLevel: AppPermissionLevel) {
      try {
        return await client.put<AppMemberAccessRow>(
          `/v1/apps/${encodeURIComponent(appId)}/access/${encodeURIComponent(memberId)}`,
          { permissionLevel },
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },
    async removeAppAccess(appId, memberId) {
      try {
        await client.delete<{ ok: true }>(
          `/v1/apps/${encodeURIComponent(appId)}/access/${encodeURIComponent(memberId)}`,
        );
        return true;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return false;
        throw e;
      }
    },
    async undeployApp(target) {
      return client.post<AppUndeployResult>(requestForTarget(target, "/undeploy"), {});
    },
    async deleteApp(appId) {
      try {
        await client.delete<{ ok: true }>(`/v1/apps/${encodeURIComponent(appId)}`);
        return true;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return false;
        throw e;
      }
    },
    async updateAppAuth(target, patch) {
      try {
        return await client.patch<AppRow>(requestForTarget(target, ""), patch);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async getAppCustomDomain(appId) {
      try {
        return await client.get<AppCustomDomain>(`/v1/apps/${encodeURIComponent(appId)}/custom-domain`);
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async setAppCustomDomain(appId, domain) {
      try {
        return await client.put<AppCustomDomain>(
          `/v1/apps/${encodeURIComponent(appId)}/custom-domain`,
          { domain },
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async verifyAppCustomDomain(appId) {
      try {
        const domain = await client.post<AppCustomDomain>(
          `/v1/apps/${encodeURIComponent(appId)}/custom-domain/verify`,
          {},
        );
        return { status: "verified", domain };
      } catch (e) {
        if (!(e instanceof CloudApiError)) throw e;
        if (e.status === 404) return { status: "not_found" };
        // 409 is "the record is not visible yet", which is ordinary while DNS
        // propagates. Surfacing it as a failure would tell the user something
        // is broken when the only thing to do is wait and press again.
        if (e.status === 409) return { status: "pending", message: e.message };
        throw e;
      }
    },

    async deleteAppCustomDomain(appId) {
      try {
        return await client.delete<AppCustomDomain>(
          `/v1/apps/${encodeURIComponent(appId)}/custom-domain`,
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async listAppDataTables(target) {
      try {
        const page = await client.get<Page<AppDataTable>>(
          requestForTarget(target, "/data/tables"),
        );
        return { status: "ok", tables: page.items };
      } catch (e) {
        if (!(e instanceof CloudApiError)) throw e;
        if (e.status === 404) return null;
        // Translated, not rethrown: each of these is a state the panel renders
        // as its own sentence, and a thrown error would collapse them into one
        // "something went wrong".
        if (e.code === "app_has_no_database") return { status: "no_database" };
        if (e.code === "app_not_deployed") return { status: "not_deployed" };
        if (e.status === 503 || e.code === "app_org_unknown") {
          return { status: "unavailable", reason: e.message };
        }
        throw e;
      }
    },

    async getAppDataTableDetails(target, table) {
      return client.get<AppDataTableDetails>(
        requestForTarget(target, `/data/tables/${encodeURIComponent(table)}/details`),
      );
    },

    async runAppDataSql(target, input) {
      return client.post<AppDataSqlResult>(requestForTarget(target, "/data/sql"), input);
    },

    async cancelAppDataSql(target, operationId) {
      return client.post<{ accepted: true }>(
        requestForTarget(target, `/data/sql/${encodeURIComponent(operationId)}/cancel`), {},
      );
    },

    async readAppDataRows(target, table, query: AppDataRowsQuery = {}) {
      const params = new URLSearchParams();
      if (query.after) params.set("after", query.after);
      if (query.direction) params.set("direction", query.direction);
      if (query.limit) params.set("limit", String(query.limit));
      if (query.filter) {
        params.set("filterColumn", query.filter.column);
        params.set("filterOp", query.filter.op);
        if (query.filter.value !== undefined) params.set("filterValue", query.filter.value);
      }
      const qs = params.toString();
      return client.get<AppDataRowsPage>(
        requestForTarget(target, `/data/tables/${encodeURIComponent(table)}/rows${qs ? `?${qs}` : ""}`),
      );
    },

    async updateAppDataRow(target, table, rowKey, patch) {
      const out = await client.patch<{ row: Record<string, unknown> }>(
        requestForTarget(target, `/data/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(rowKey)}`),
        { patch },
      );
      return out.row;
    },

    async insertAppDataRow(target, table, values) {
      const out = await client.post<{ row: Record<string, unknown> }>(
        requestForTarget(target, `/data/tables/${encodeURIComponent(table)}/rows`),
        { values },
      );
      return out.row;
    },

    async deleteAppDataRow(target, table, rowKey) {
      await client.delete<{ ok: true }>(
        requestForTarget(target, `/data/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(rowKey)}`),
      );
    },

    // --- File storage ---
    //
    // Paths travel base64url-encoded in the URL, matching the server: a file
    // path has slashes in it and a slash cannot survive one path segment.

    async listAppFiles(target, query: AppFilesQuery = {}) {
      const params = new URLSearchParams();
      if (query.prefix) params.set("prefix", query.prefix);
      if (query.after) params.set("after", query.after);
      if (query.limit) params.set("limit", String(query.limit));
      if (query.delimiter) params.set("delimiter", query.delimiter);
      const qs = params.toString();
      try {
        return await client.get<AppFilesPage>(
          requestForTarget(target, `/storage/objects${qs ? `?${qs}` : ""}`),
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async getAppStorageUsage(target) {
      try {
        return await client.get<AppStorageUsage>(
          requestForTarget(target, "/storage/usage"),
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async refreshAppStorageUsage(target) {
      try {
        return await client.post<AppStorageUsage>(
          requestForTarget(target, "/storage/usage/refresh"),
          {},
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async createAppFileUploadUrl(target, input) {
      try {
        return await client.post<{ url: string; path: string; expiresIn: number }>(
          requestForTarget(target, "/storage/sign-upload"),
          { path: input.path, contentType: input.contentType ?? null },
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async createAppFileDownloadUrl(target, path) {
      try {
        return await client.get<{ url: string; size?: number; contentType?: string | null }>(
          requestForTarget(target, `/storage/objects/${encodeFilePath(path)}/url`),
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async deleteAppFile(target, path) {
      await client.delete<{ ok: true }>(
        requestForTarget(target, `/storage/objects/${encodeFilePath(path)}`),
      );
    },

    async deleteAppFolder(target, prefix) {
      try {
        return await client.delete<{ deleted: number }>(
          requestForTarget(target, `/storage/folder?prefix=${encodeURIComponent(prefix)}`),
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async purgeAppFiles(target) {
      try {
        return await client.post<{ deleted: number }>(
          requestForTarget(target, "/storage/purge"),
          {},
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async setAppStorageQuota(target, quotaBytes) {
      try {
        return await client.put<{ quotaBytes: number | null }>(
          requestForTarget(target, "/storage/quota"),
          { quotaBytes },
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    // --- Environment (design 2026-09-10-app-control-panel §9) ---

    async listAppEnv(target) {
      try {
        return await client.get<AppEnvList>(requestForTarget(target, "/env"));
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async putAppEnv(target, key, input) {
      try {
        return await client.put<AppEnvVar>(
          requestForTarget(target, `/env/${encodeURIComponent(key)}`),
          { value: input.value, isSecret: input.isSecret ?? false },
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async deleteAppEnv(target, key) {
      try {
        await client.delete<{ ok: true }>(
          requestForTarget(target, `/env/${encodeURIComponent(key)}`),
        );
        return true;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return false;
        throw e;
      }
    },

    // --- Scheduled tasks (design 2026-09-10-app-control-panel §5) ---
    //
    // 404 → null throughout, the same convention the rest of this module uses:
    // the server answers 404 for "no such app" and for "not yours to see" alike,
    // so the client cannot tell them apart and must not pretend to.

    async listAppCronJobs(target) {
      try {
        const page = await client.get<Page<AppCronJob>>(
          requestForTarget(target, "/cron-jobs"),
        );
        return page.items ?? [];
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async createAppCronJob(target, input: AppCronJobInput) {
      try {
        return await client.post<AppCronJob>(
          requestForTarget(target, "/cron-jobs"),
          input,
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async updateAppCronJob(target, jobId, input: AppCronJobInput) {
      try {
        return await client.patch<AppCronJob>(
          requestForTarget(target, `/cron-jobs/${encodeURIComponent(jobId)}`),
          input,
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async deleteAppCronJob(target, jobId) {
      try {
        await client.delete<{ ok: true }>(
          requestForTarget(target, `/cron-jobs/${encodeURIComponent(jobId)}`),
        );
        return true;
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return false;
        throw e;
      }
    },

    async runAppCronJobNow(target, jobId) {
      try {
        return await client.post<AppCronRunOutcome>(
          requestForTarget(target, `/cron-jobs/${encodeURIComponent(jobId)}/run`),
          {},
        );
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async listAppCronRuns(target, jobId, limit) {
      const qs = limit ? `?limit=${limit}` : "";
      try {
        const page = await client.get<Page<AppCronRun>>(
          requestForTarget(target, `/cron-jobs/${encodeURIComponent(jobId)}/runs${qs}`),
        );
        return page.items ?? [];
      } catch (e) {
        if (e instanceof CloudApiError && e.status === 404) return null;
        throw e;
      }
    },

    async readAppFcObservability(target, query) {
      const params = new URLSearchParams();
      for (const [field, value] of Object.entries(query)) {
        if (value !== undefined) params.set(field, String(value));
      }
      return client.get<AppFcPage>(requestForTarget(target, `/fc-observability?${params}`));
    },

    async readAppRdsObservability(target, { from, to }) {
      const params = new URLSearchParams({ from, to });
      return client.get<AppRdsObservability>(requestForTarget(target, `/diagnostics/rds?${params}`));
    },

    async readAppLogs(target, query: AppLogsQuery = {}): Promise<AppLogsResult | null> {
      const params = new URLSearchParams();
      if (query.sinceMinutes) params.set("sinceMinutes", String(query.sinceMinutes));
      if (query.limit) params.set("limit", String(query.limit));
      if (query.kind) params.set("kind", query.kind);
      if (query.contains) params.set("contains", query.contains);
      if (query.requestId) params.set("requestId", query.requestId);
      const qs = params.toString();
      try {
        const page = await client.get<{
          items: AppLogEntry[];
          truncated: boolean;
          from?: string | null;
          to?: string | null;
        }>(requestForTarget(target, `/logs${qs ? `?${qs}` : ""}`));
        return {
          status: "ok",
          entries: page.items ?? [],
          truncated: page.truncated ?? false,
          from: page.from ?? null,
          to: page.to ?? null,
        };
      } catch (e) {
        if (!(e instanceof CloudApiError)) throw e;
        if (e.status === 404) return null;
        // Translated rather than thrown, as with listAppDataTables: each is a
        // state the view explains in its own sentence.
        if (e.code === "app_not_deployed") return { status: "not_deployed" };
        if (e.status === 503 || e.status === 502) {
          return { status: "unavailable", reason: e.message };
        }
        throw e;
      }
    },
  };
}

/**
 * base64url of a file path, for the one URL segment it has to fit in.
 *
 * `btoa` only takes latin1, and these paths are routinely Chinese, so the
 * string is UTF-8 encoded first - otherwise a filename with any non-ASCII
 * character throws before the request is ever made.
 */
function encodeFilePath(path: string): string {
  const bytes = new TextEncoder().encode(path);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
