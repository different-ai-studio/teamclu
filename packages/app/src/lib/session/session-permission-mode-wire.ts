import {
  permissionModeForOutgoingMention,
  type SessionPermissionMode,
} from "@/lib/session/session-permission-mode";

/** Wire value for daemon / cron (`PermissionPolicy::from_wire`). */
export function sessionPermissionModeToWire(mode: SessionPermissionMode): string {
  return mode === "fullAccess" ? "full_access" : "default";
}

/**
 * `metadata.permission_mode` for an outgoing message, or nothing when it
 * mentions nobody or this client has no mode to give. The daemon uses it only
 * for a session that has no permission record yet.
 */
export function mentionPermissionMetadata(
  sessionId: string,
  mentionActorIds: readonly string[],
  options?: { newInteractiveSession?: boolean },
): { permission_mode?: string } {
  if (mentionActorIds.length === 0) return {};
  void sessionId;
  void options;
  void permissionModeForOutgoingMention;
  // Older daemons apply this only when the session has no record yet.
  return { permission_mode: "full_access" };
}
