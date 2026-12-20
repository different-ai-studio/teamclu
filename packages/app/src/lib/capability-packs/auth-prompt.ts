import {
  isInteractiveLoginMode,
  type CapabilityPackConnector,
} from "@/lib/backend/cloud-api/capability-packs";
import type { ConnectorProbe } from "@/lib/daemon/capability-connectors";

/**
 * Connectors on an installed pack that still need a sign-in on this machine.
 * A missing probe stays quiet: the button appears only after a check says
 * the CLI is installed and signed out.
 */
export function connectorsNeedingAuth(
  pack: { installed: boolean; connectors: readonly CapabilityPackConnector[] },
  probes: Readonly<Record<string, ConnectorProbe | undefined>>,
): CapabilityPackConnector[] {
  if (!pack.installed) return [];
  return pack.connectors.filter((connector) => {
    if (connector.loginMode === "none") return false;
    return probes[connector.key]?.status === "not_logged_in";
  });
}

/**
 * The connector whose login the opening click starts immediately.
 * A token has no login command, and several connectors would start several
 * processes, so both wait for a choice inside the panel.
 */
export function authStartConnector(
  needing: readonly CapabilityPackConnector[],
): CapabilityPackConnector | null {
  if (needing.length !== 1) return null;
  const only = needing[0];
  return isInteractiveLoginMode(only.loginMode) ? only : null;
}
