import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { useCurrentTeamStore } from "@/stores/current-team";
import { useCapabilityPackAuthStore } from "@/stores/capability-pack-auth";
import { getBackend } from "@/lib/backend/provider";
import { probeManagedConnector, type ConnectorProbe } from "@/lib/daemon/capability-connectors";
import { isTauri } from "@/lib/utils";
import {
  drainPendingConnectorBootstrap,
  peekPendingConnectorBootstrapKeys,
  subscribePendingConnectorBootstrap,
} from "@/lib/auth/connector-bootstrap";

/**
 * Watches the in-memory `connectorBootstrap` queue populated by
 * `redeemLoginHandoff` and automatically triggers `POST /v1/tools/connectors/bootstrap-login`
 * on the local `amuxd` as soon as the user's team context is ready.
 *
 * Non-blocking: if the daemon is offline or the grant expired, TeamClu login
 * succeeds normally and a gentle toast tells the user they can reconnect from
 * Capability Packs.
 */
export function PartnerConnectorBootstrapEffect() {
  const { t } = useTranslation();
  const userId = useAuthStore((s) => s.session?.user?.id ?? null);
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null);
  const noteProbes = useCapabilityPackAuthStore((s) => s.noteProbes);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    return subscribePendingConnectorBootstrap(() => setTick((n) => n + 1));
  }, []);

  useEffect(() => {
    if (!isTauri() || !userId || !teamId) return;
    if (peekPendingConnectorBootstrapKeys().length === 0) return;

    let cancelled = false;
    void (async () => {
      try {
        const packs = await getBackend().capabilityPacks.listCapabilityPacks(teamId);
        if (cancelled) return;
        const result = await drainPendingConnectorBootstrap({ teamId, packs });
        if (cancelled) return;

        // Refresh connector status probes for any pack that just authenticated.
        const touchedSlugs = new Set(result.succeeded.map((s) => s.packSlug));
        for (const slug of touchedSlugs) {
          const pack = packs.find((p) => p.slug === slug);
          if (!pack) continue;
          const probes: Record<string, ConnectorProbe> = {};
          await Promise.all(
            pack.connectors.map(async (connector) => {
              try {
                probes[connector.key] = await probeManagedConnector(connector);
              } catch {
                // Ignore transient probe errors; UI refreshes when opened.
              }
            }),
          );
          if (!cancelled && Object.keys(probes).length > 0) {
            noteProbes(slug, probes);
          }
        }

        if (result.failed.length > 0) {
          toast.warning(
            t(
              "teamShare.packsBootstrapLoginFailed",
              "Automatic tool sign-in did not complete. Open Capability Packs to reconnect.",
            ),
          );
        }
      } catch (err) {
        if (!cancelled) {
          console.warn("[partner-bootstrap] failed to drain connector bootstrap", err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [userId, teamId, tick, noteProbes, t]);

  return null;
}
