import type { CapabilityPackConnector, CapabilityPackLoginMode } from "@/lib/backend/cloud-api/capability-packs";
import { daemonRequest } from "@/lib/daemon/daemon-local-client";

export type ConnectorRuntimeStatus = "not_installed" | "version_too_low" | "not_logged_in" | "available";

export interface ConnectorProbe {
  status: ConnectorRuntimeStatus;
  installedVersion: string | null;
  updateAvailable: boolean;
  detail: string | null;
}

export interface ConnectorLogin {
  id: string;
  loginMode: CapabilityPackLoginMode;
  state: "running" | "exited";
  exitCode: number | null;
  /** stdout + stderr so far, cleaned of terminal escapes. Grows while running. */
  output: string;
  qrPngBase64: string | null;
}

export interface ConnectorBootstrapOutcome {
  authenticated: boolean;
  version: string;
}

function bodyOf(connector: CapabilityPackConnector) {
  return {
    connectorKey: connector.key,
    npmPackage: connector.npmPackage,
    lockedVersion: connector.lockedVersion,
    detectBin: connector.detectBin,
    detectArgs: connector.detectArgs,
    minVersion: connector.minVersion,
    loginCheckArgs: connector.loginCheckArgs,
    loginArgs: connector.loginArgs,
    bootstrapLoginArgs: connector.bootstrapLoginArgs ?? [],
    runtimeEnv: connector.runtimeEnv ?? {},
    loginMode: connector.loginMode,
    registryUrl: connector.registryUrl,
  };
}

export function installManagedConnector(connector: CapabilityPackConnector) {
  return daemonRequest<{ version: string; registry: string; alreadyPresent: boolean }>(
    "/v1/tools/connectors/install",
    { method: "POST", body: JSON.stringify(bodyOf(connector)) },
  );
}

export function probeManagedConnector(connector: CapabilityPackConnector) {
  return daemonRequest<ConnectorProbe>("/v1/tools/connectors/status", {
    method: "POST",
    body: JSON.stringify(bodyOf(connector)),
  });
}

export function removeManagedConnector(connectorKey: string) {
  return daemonRequest<{ removed: boolean }>("/v1/tools/connectors/remove", {
    method: "POST",
    body: JSON.stringify({ connectorKey }),
  });
}

export async function startManagedConnectorLogin(connector: CapabilityPackConnector) {
  const started = await daemonRequest<{ id: string }>("/v1/tools/connectors/login", {
    method: "POST",
    body: JSON.stringify(bodyOf(connector)),
  });
  return started.id;
}

export function readManagedConnectorLogin(id: string) {
  return daemonRequest<ConnectorLogin>(`/v1/tools/connectors/login/${encodeURIComponent(id)}`);
}

export function cancelManagedConnectorLogin(id: string) {
  return daemonRequest<{ cancelled: boolean }>(
    `/v1/tools/connectors/login/${encodeURIComponent(id)}/cancel`,
    { method: "POST" },
  );
}

/**
 * Non-interactive CLI sign-in using a one-time opaque handoff grant.
 * The local daemon pipes `grant` ONLY over stdin to `bootstrapLoginArgs`.
 */
export function bootstrapManagedConnectorLogin(
  connector: CapabilityPackConnector,
  grant: string,
  teamId?: string | null,
) {
  return daemonRequest<ConnectorBootstrapOutcome>("/v1/tools/connectors/bootstrap-login", {
    method: "POST",
    body: JSON.stringify({
      connector: bodyOf(connector),
      grant,
      ...(teamId ? { teamId } : {}),
    }),
  });
}
