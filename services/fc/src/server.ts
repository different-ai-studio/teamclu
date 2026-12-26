import { serve } from "@hono/node-server";
import { createApp, createDeploymentReceiptHandoffApp } from "./app.js";
import { readDeploymentReceiptHandoffConfig } from "./lib/routes/app-api-deployment-receipt-handoff.js";
import { createKongShutdown, startDirectKongRuntime } from "./lib/app-api/direct-kong-runtime.js";
import { createStageOnePublisher } from "./lib/app-api/publisher-control-plane.js";
import { makeStageOnePublisherRpc } from "./lib/supabase-repo/app-api-stage-one-publisher.js";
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

const stopDirectKong = startDirectKongRuntime();
const app = createApp({
  stageOnePublisher: stopDirectKong ? null : createStageOnePublisher(process.env, makeStageOnePublisherRpc),
  ...appCopyRuntimeFromEnv(),
  createRepository: makeBusinessRepoFactory(),
  createAuthRepository: makeAuthRepoFactory(),
  // Marketplace admin (shared-secret). Without this, POST
  // /v1/admin/marketplace/* returns 503.
  createSystemRepository: makeSystemRepoFactory(),
  // Serves apps on their own hostnames.
  lookupVanityApp: vanityLookup(),
  lookupLoginApp: loginAppLookup(),
  wecomApps: () => configuredSsoService()?.wecomApps ?? null,
  resolveTenantIdentity: tenantIdentityLookup(),
  // Registers /internal/traefik/dynamic; it answers 404 until
  // APPS_TRAEFIK_PROVIDER_TOKEN is set, which only belayo does.
  listTraefikCustomDomains: traefikCustomDomainsLookup(),
  resolveRoleIdentities: appOrgRoleIdentitiesLookup(),
  resolveVisitorRoles: visitorRolesLookup(),
  // /__teamclu/action on app hosts → the app's main session.
  appActions: appActionsHook(),
});

const parsedPort = Number(process.env.PORT);
const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 9000;
const hostname = process.env.HOST ?? "0.0.0.0";

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[fc] listening on http://${hostname}:${info.port}`);
});

if (stopDirectKong) {
  const shutdown = createKongShutdown(
    stopDirectKong,
    () => new Promise<void>(resolve => server.close(() => resolve())),
    () => {
      console.error("[fc] direct Kong shutdown grace period expired");
      process.exit(1);
    },
  );
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

try {
  const handoff = readDeploymentReceiptHandoffConfig();
  if (handoff) {
    if (handoff.port === port) throw Error("Private handoff port must differ from Cloud API port");
    const privateApp = createDeploymentReceiptHandoffApp(handoff);
    const privateServer = serve({ fetch: privateApp.fetch, port: handoff.port, hostname: handoff.hostname });
    privateServer.on("error", () => console.error("[fc] private deployment receipt handoff listener unavailable"));
    const remaining = Math.max(0, Date.parse(handoff.scope.expiresAt) - handoff.now());
    setTimeout(() => { privateServer.close(); }, remaining).unref();
  }
} catch {
  console.error("[fc] private deployment receipt handoff configuration rejected");
}

startLowBalanceAlertDrain();
startApprovalNotices();
