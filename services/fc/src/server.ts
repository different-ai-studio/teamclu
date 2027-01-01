import { createGatewayListener } from "./lib/app-gateway/listener.js";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { startAppApiControllers } from "./lib/app-api/controller-startup.js";
import { createControllerShutdown } from "./lib/app-api/controller-drain.js";
import { startApprovalNotices } from "./lib/approvals/notice-runtime.js";
import { startLowBalanceAlertDrain } from "./lib/low-balance-alert-runtime.js";
import {
  makeBusinessRepoFactory,
  appCopyRuntimeFromEnv,
  configuredSsoService,
  makeAuthRepoFactory,
  makeSystemRepoFactory,
  vanityLookup,
  loginAppLookup,
  tenantIdentityLookup,
  traefikCustomDomainsLookup,
  appOrgRoleIdentitiesLookup,
  visitorRolesLookup,
  appActionsHook,
} from "./index.js";

const stopAppApiControllers = startAppApiControllers();
const lookupVanityApp = vanityLookup();
const resolveRoleIdentities = appOrgRoleIdentitiesLookup();
const resolveVisitorRoles = visitorRolesLookup();
const wecomApps = () => configuredSsoService()?.wecomApps ?? null;
const app = createApp({
  ...appCopyRuntimeFromEnv(),
  createRepository: makeBusinessRepoFactory(),
  createAuthRepository: makeAuthRepoFactory(),
  // Marketplace admin (shared-secret). Without this, POST
  // /v1/admin/marketplace/* returns 503.
  createSystemRepository: makeSystemRepoFactory(),
  // Serves apps on their own hostnames.
  lookupVanityApp,
  lookupLoginApp: loginAppLookup(),
  wecomApps,
  resolveTenantIdentity: tenantIdentityLookup(),
  // Registers /internal/traefik/dynamic; it answers 404 until
  // APPS_TRAEFIK_PROVIDER_TOKEN is set, which only belayo does.
  listTraefikCustomDomains: traefikCustomDomainsLookup(),
  resolveRoleIdentities,
  resolveVisitorRoles,
  // /__teamclu/action on app hosts → the app's main session.
  appActions: appActionsHook(),
});

const parsedPort = Number(process.env.PORT);
const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 9000;
const hostname = process.env.HOST ?? "0.0.0.0";

const gateway = createGatewayListener(process.env, {
  lookup: lookupVanityApp,
  gate: {
    resolveRoleIdentities,
    resolveVisitorRoles,
    checkWecomLink: async (userId, scope) => (await wecomApps()?.checkLink?.(userId, scope)) ?? false,
  },
});
gateway?.server.listen(gateway.port, hostname);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[fc] listening on http://${hostname}:${info.port}`);
});

if (stopAppApiControllers || gateway) {
  const shutdown = createControllerShutdown(
    stopAppApiControllers ?? (async () => {}),
    async () => {
      await Promise.all([
        new Promise<void>(resolve => server.close(() => resolve())),
        gateway && new Promise<void>(resolve => gateway.server.close(() => resolve())),
      ]);
    },
    () => {
      console.error("[fc] App API controller shutdown grace period expired");
      process.exit(1);
    },
  );
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

startLowBalanceAlertDrain();
startApprovalNotices();
