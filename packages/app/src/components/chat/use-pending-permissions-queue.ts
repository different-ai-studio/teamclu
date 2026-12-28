/** Permission / approval queue for a composer surface (main session or thread). */
export function usePendingPermissionsQueue(permissionSessionId: string | null) {
  // Tool approval cards are gone. The arguments stay so callers do not change.
  return {
    permissionSessionId,
    visiblePermissions: [] as never[],
    currentEntry: null,
    queuedCount: 0,
    waitingRequesterActorId: null as string | null,
    onReplyStart: (_permissionId: string) => {},
    onReplyRollback: (_permissionId: string) => {},
  };
}
