// Fixed for the lifetime of a router. Operators must verify every replica before
// considering a phase active. This does not pause independent workers.
export function appManagementGate(mode = process.env.APPS_MANAGEMENT_MODE ?? "normal") {
  if (mode !== "normal" && mode !== "drain" && mode !== "paused") {
    throw new Error("Invalid APPS_MANAGEMENT_MODE");
  }

  // Classify registered patterns, never user-supplied paths or headers.
  return (method: string, route: string, auth: string): boolean => {
    if (mode === "normal" || auth === "app-token") return false;
    if (auth === "cron-tick") return mode === "paused";
    if (route !== "/v1/apps" && !route.startsWith("/v1/apps/") &&
        !route.startsWith("/v1/teams/:teamId/api-confirmations")) return false;

    // Fetching a new deploy key mutates Forge. Returning one must stay possible.
    if (method === "GET") return route === "/v1/apps/:appId/git-credential";
    if (method === "DELETE" && route === "/v1/apps/:appId/git-credential/:deployKeyId") return false;
    if (method === "POST" && route === "/v1/apps/:appId/actions/:actionId/ack") return false;

    if (mode === "drain") {
      if (method === "POST" && route === "/v1/apps/:appId/deploy/finalize") return false;
      if (method === "DELETE" && route === "/v1/apps/:appId/deploy/preflight") return false;
    }
    return true;
  };
}
