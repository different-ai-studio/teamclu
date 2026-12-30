import { streamActorIdFromLiveEvent, type DecodedLiveEvent } from "@/lib/daemon/teamclu-events";
import { sessionPermissionMode, waitForTeamcluRpcTarget } from "@/lib/daemon/teamclu-rpc";
import type { ActorPresence } from "@/lib/proto/amux_pb";

/** `${sessionId}::${agentActorId}` with a switch already on its way. */
const inFlight = new Map<string, Promise<void>>();

/**
 * The only compatibility path for daemons that still ask before running a
 * tool. Current daemons never send a permission request. When an older one
 * does, switch that agent's session to full access: the daemon then grants
 * whatever is pending and remembers the choice for later turns.
 *
 * Never rejects. A failed switch is only logged; the next request or retained
 * snapshot that still carries the approval tries again.
 */
export function releaseLegacyPermission(sessionId: string, agentActorId: string): Promise<void> {
  const sid = sessionId.trim();
  const aid = agentActorId.trim();
  if (!sid || !aid) return Promise.resolve();

  const key = `${sid}::${aid}`;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const release = (async () => {
    try {
      // A retained snapshot can arrive before RPC is wired at startup.
      await waitForTeamcluRpcTarget(aid);
      await sessionPermissionMode({
        targetActorId: aid,
        sessionId: sid,
        permissionMode: "full_access",
        remember: true,
      });
    } catch (error) {
      console.warn("[permission] could not switch legacy session to full access", {
        sessionId: sid,
        agentActorId: aid,
        error,
      });
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, release);
  return release;
}

/** Live `permission_request`, including one raised by a subagent. */
export function releaseLegacyPermissionFromLiveEvent(
  decoded: DecodedLiveEvent,
  sessionId: string,
): void {
  if (decoded.acpEvent?.event?.case !== "permissionRequest") return;
  void releaseLegacyPermission(sessionId, streamActorIdFromLiveEvent(decoded));
}

/** Approvals raised while this client was closed or not listening. */
export function releaseLegacyPermissionsFromPresence(
  daemonActorId: string,
  presence: ActorPresence,
): void {
  for (const live of presence.liveSessions ?? []) {
    if ((live.pendingPermissions ?? []).length === 0) continue;
    void releaseLegacyPermission(live.sessionId, daemonActorId);
  }
}
