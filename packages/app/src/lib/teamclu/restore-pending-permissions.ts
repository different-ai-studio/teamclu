import type { ActorPresence, AcpPermissionRequest } from "@/lib/proto/amux_pb";
import type { StreamingPermissionRequest } from "@/stores/v2-streaming-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";
import { handleAcpPermissionRequest } from "@/lib/teamclu/handle-acp-permission-request";
import { wasPermissionRecentlyResolved } from "@/lib/teamclu/handle-session-event-permission-resolved";

/** The proto request in the shape the live path stores. */
export function permissionRequestFromProto(pr: AcpPermissionRequest): StreamingPermissionRequest {
  return {
    requestId: pr.requestId ?? "",
    toolName: pr.toolName ?? "",
    description: pr.description ?? "",
    params: pr.params ?? {},
    requesterActorId: pr.params?.requester_actor_id?.trim() || undefined,
    options: (pr.options ?? []).map((o) => ({
      optionId: o.optionId ?? "",
      kind: o.kind ?? "",
      name: o.name ?? "",
    })),
  };
}

/**
 * Show approvals the daemon is still waiting on, from its retained snapshot.
 *
 * The live `permission_request` reaches only clients that had the session open
 * when it fired. `LiveSession.pending_permissions` is the daemon's retained
 * copy, so opening the app (or the session) later still shows the approval
 * instead of leaving the agent waiting with nothing on screen. Goes through
 * the same handler as the live event, so who may answer and the OS banner are
 * decided in one place. A request this client already holds, or saw resolved,
 * is left alone.
 */
export function restorePendingPermissionsFromPresence(
  daemonActorId: string,
  presence: ActorPresence,
): number {
  const store = useV2StreamingStore.getState();
  let restored = 0;
  for (const live of presence.liveSessions ?? []) {
    const pending = live.pendingPermissions ?? [];
    if (pending.length === 0) continue;
    const held = store.byKey[`${live.sessionId}::${daemonActorId}`]?.pendingPermissionsByRequestId ?? {};
    for (const pr of pending) {
      const requestId = pr.requestId?.trim() ?? "";
      if (!requestId || held[requestId] || wasPermissionRecentlyResolved(requestId)) continue;
      restored += 1;
      void handleAcpPermissionRequest({
        sessionId: live.sessionId,
        agentActorId: daemonActorId,
        request: permissionRequestFromProto(pr),
      });
    }
  }
  return restored;
}
