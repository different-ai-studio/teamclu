import { ApiError } from "../http-utils.js";

export type TargetInput = {
  appId: string;
  requestedId: string | null;
  initialId: string | null;
  enabledAt: string | null;
  phase: "legacy" | "shadow" | "active";
  operation: "summary" | "detail" | "write";
  /** Caller-visible identities already constrained to appId. */
  authorizedIds: ReadonlySet<string>;
};

export type Target = { appId: string; environmentId: string | null; mode: "legacy" | "active" };

export function environmentUnavailable(): never {
  throw new ApiError(503, "app_environment_unavailable", "Cannot verify the app environment");
}

/** After the ordinary app permission gate. Only active multi-environment apps may select a secondary identity. */
export function resolveTarget(input: TargetInput): Target {
  const { appId, requestedId, initialId, enabledAt, phase, operation, authorizedIds } = input;
  if (requestedId !== null && (!authorizedIds.has(requestedId) ||
      (requestedId !== initialId && (phase !== "active" || enabledAt === null)))) {
    throw new ApiError(404, "not_found", "app environment not found");
  }
  if (requestedId === null && enabledAt !== null && operation !== "summary") {
    throw new ApiError(409, "app_environment_required", "Specify appEnvironmentId for this operation");
  }
  if (phase === "legacy" || phase === "shadow") {
    if (requestedId !== null || enabledAt !== null) environmentUnavailable();
    return { appId, environmentId: null, mode: "legacy" };
  }
  if (phase !== "active" || !initialId) environmentUnavailable();
  if (operation === "summary" && requestedId === null) {
    return { appId, environmentId: null, mode: "active" };
  }
  const environmentId = requestedId ?? initialId;
  if (!authorizedIds.has(environmentId)) throw new ApiError(404, "not_found", "app environment not found");
  return { appId, environmentId, mode: "active" };
}
