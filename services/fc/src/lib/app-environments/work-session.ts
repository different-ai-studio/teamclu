import { ApiError } from "../http-utils.js";
import type { WorkBinding, WorkTarget } from "../repository-contract.js";
import { resolveBuildSource } from "./build-source.js";
import { environmentUnavailable } from "./resolve.js";

function stale(): never {
  throw new ApiError(409, "app_work_binding_conflict", "Confirm the current source in a new work session");
}

export async function appWorkBinding(
  actor: Parameters<typeof resolveBuildSource>[1],
  appId: string,
  sessionId: string,
  target?: WorkTarget,
): Promise<WorkBinding | null> {
  async function check(source: Pick<WorkBinding, "branch" | "repositoryId" | "bindingRevision"> | null) {
    const { data, error } = await actor.service.rpc("app_work_binding", {
      p_user: actor.userId, p_app: appId, p_session: sessionId,
      p_environment: target?.appEnvironmentId ?? null, p_source: source,
    });
    if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Work access denied");
    if (error?.code === "PT404") throw new ApiError(404, "not_found", "Work session unavailable");
    if (["PT409", "55P03", "23505"].includes(error?.code)) stale();
    if (error) environmentUnavailable();
    if (data === null) return null;
    if (data?.appId !== appId || data.sessionId !== sessionId || !data.appEnvironmentId) environmentUnavailable();
    return data as WorkBinding;
  }

  // Reject non-participants before any provider I/O. GET never writes, even
  // if the row disappears between the two transactions.
  const existing = await check(null);
  const appEnvironmentId = target?.appEnvironmentId ?? existing?.appEnvironmentId;
  if (!appEnvironmentId) return null;
  const { repositoryId, branch, bindingRevision } = await resolveBuildSource({ appId, appEnvironmentId }, actor);
  const matches = (pin: WorkBinding) => pin.repositoryId === repositoryId && pin.branch === branch
    && pin.bindingRevision === bindingRevision && pin.appEnvironmentId === appEnvironmentId;
  if ((existing && !matches(existing)) || (target && target.expectedBindingRevision !== bindingRevision)) stale();
  const proof = { repositoryId, branch, bindingRevision };
  const current = await check(target ? proof : null);
  if (!current || !matches(current)) stale();
  return { appId, sessionId, appEnvironmentId, ...proof };
}
