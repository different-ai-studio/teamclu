export type AppTarget = { appId: string; appEnvironmentId: string };
export type EnvironmentMode = "legacy" | "pilot" | "multi" | "unknown";
export type EnvironmentChoice = {
  appEnvironmentId: string;
  code: string;
  name: string;
  branch: string | null;
  bindingRevision: string;
  lifecycle: string;
  frozen?: boolean;
};
export type EnvironmentPage = {
  items: EnvironmentChoice[];
  defaultEnvironmentId: string | null;
  defaultWorkEnvironmentId: string | null;
};

export function environmentMode(value: unknown): EnvironmentMode {
  return value === "legacy" || value === "pilot" || value === "multi" ? value : "unknown";
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export function appEnvironmentQuery(target: AppTarget, params = new URLSearchParams()): string {
  if (!isUuid(target.appId) || !isUuid(target.appEnvironmentId) ||
      ["appEnvironmentId", "environmentId", "gatewayEnvironmentId"].some(key => params.has(key))) {
    throw new Error("Invalid or conflicting app environment target");
  }
  const query = new URLSearchParams(params);
  query.set("appEnvironmentId", target.appEnvironmentId);
  return `?${query}`;
}

export function readEnvironmentPage(appId: string, page: EnvironmentPage & { appId: string }): EnvironmentPage {
  if (!isUuid(appId) || page?.appId !== appId || !Array.isArray(page.items)) {
    throw new Error("Unverified app environment list");
  }
  const ids = new Set<string>();
  const items = page.items.map(item => {
    const { appEnvironmentId, code, name, branch, bindingRevision, lifecycle, frozen } = item;
    if (!isUuid(appEnvironmentId) || ids.has(appEnvironmentId) ||
        typeof code !== "string" || typeof name !== "string" || typeof lifecycle !== "string" ||
        (frozen !== undefined && typeof frozen !== "boolean") ||
        (branch !== null && typeof branch !== "string") ||
        typeof bindingRevision !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(bindingRevision) ||
        BigInt(bindingRevision) > 9223372036854775807n) {
      throw new Error("Invalid app environment record");
    }
    ids.add(appEnvironmentId);
    return { appEnvironmentId, code, name, branch, bindingRevision, lifecycle, ...(frozen === undefined ? {} : { frozen }) };
  });
  const { defaultEnvironmentId, defaultWorkEnvironmentId } = page;
  if ([defaultEnvironmentId, defaultWorkEnvironmentId].some(id => id !== null && !ids.has(id))) {
    throw new Error("Invalid app environment default");
  }
  return { items, defaultEnvironmentId, defaultWorkEnvironmentId };
}
