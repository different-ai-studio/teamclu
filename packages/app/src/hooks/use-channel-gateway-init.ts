/** Channel gateway auto-start once the daemon answers, plus the keep-alive poll.
 *
 * Not tied to a folder: the window's folder follows the open session
 * (ADR-0017), and gateways are the daemon's, for every session.
 *
 * STR-11: split out of `hooks/useAppInit.ts`, which exported ten unrelated
 * hooks and one event-name constant from one 647-line file.
 */
import { useEffect, useRef } from "react";
import { useWorkspaceStore } from "@/stores/workspace";
import { useChannelsStore } from "@/stores/channels-store";
import { useShallow } from "zustand/react/shallow";

export function useChannelGatewayInit() {
  const daemonReady = useWorkspaceStore((s) => s.daemonHttpReady);
  const {
    autoStartEnabledGateways,
    loadConfig: loadChannelsConfig,
    keepAliveCheck,
  } = useChannelsStore(
    useShallow((s) => ({ autoStartEnabledGateways: s.autoStartEnabledGateways, loadConfig: s.loadConfig, keepAliveCheck: s.keepAliveCheck })),
  );
  const hasAutoStarted = useRef(false);

  // When the daemon becomes ready: load channel configs and auto-start enabled gateways
  useEffect(() => {
    if (daemonReady && !hasAutoStarted.current) {
      hasAutoStarted.current = true;
      console.log("[App] Daemon ready, loading channel configs and auto-starting...");
      loadChannelsConfig()
        .then(() => {
          autoStartEnabledGateways();
        })
        .catch((err: unknown) => {
          console.error("[App] Failed to load channel configs for auto-start:", err);
        });
    }
  }, [daemonReady, autoStartEnabledGateways, loadChannelsConfig]);

  // Keep-alive: periodically check enabled channels and restart if disconnected/errored
  useEffect(() => {
    if (!daemonReady) return;
    const keepAliveInterval = setInterval(() => {
      keepAliveCheck().catch((err: unknown) => {
        console.warn("[App] Keep-alive check failed:", err);
      });
    }, 30_000);
    return () => clearInterval(keepAliveInterval);
  }, [daemonReady, keepAliveCheck]);
}
