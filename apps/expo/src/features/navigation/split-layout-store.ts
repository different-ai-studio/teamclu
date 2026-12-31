import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Shared selection + persistence for the wide-screen split layout, ported from
 * iOS `SessionsHome` (`lastSessionKey`, `restoreDetailIfNeeded`, and folding
 * handoff between compact and regular widths).
 */

export type SplitSelectionSnapshot = {
  teamId: string | null;
  sessionId: string | null;
  focusMessageId: string | null;
};

const EMPTY_SNAPSHOT: SplitSelectionSnapshot = {
  teamId: null,
  sessionId: null,
  focusMessageId: null,
};

let snapshot: SplitSelectionSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function lastSplitSessionKey(teamId: string): string {
  return `teamclu.splitLayout.lastSessionId.${teamId}`;
}

/**
 * Picks which session to open in the split detail column when none is active
 * yet: the team's remembered last session if it is still in the list, else the
 * first listed session (matching iOS `SessionsHome.restoreDetailIfNeeded`).
 */
export function pickRestoredSessionId(
  sessions: ReadonlyArray<{ sessionId: string }>,
  storedSessionId: string | null,
): string | null {
  if (sessions.length === 0) return null;
  if (storedSessionId && sessions.some((session) => session.sessionId === storedSessionId)) {
    return storedSessionId;
  }
  return sessions[0].sessionId;
}

export async function loadLastSplitSessionId(teamId: string): Promise<string | null> {
  if (!teamId) return null;
  try {
    const raw = await AsyncStorage.getItem(lastSplitSessionKey(teamId));
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export async function saveLastSplitSessionId(teamId: string, sessionId: string): Promise<void> {
  if (!teamId || !sessionId) return;
  try {
    await AsyncStorage.setItem(lastSplitSessionKey(teamId), sessionId);
  } catch {
    // Best-effort persistence: the in-memory selection still works.
  }
}

export function getSplitSelectionSnapshot(): SplitSelectionSnapshot {
  return snapshot;
}

export function subscribeSplitSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function selectSplitSession(
  teamId: string,
  sessionId: string,
  focusMessageId?: string | null,
): void {
  if (!teamId || !sessionId) return;
  const nextFocus = focusMessageId?.trim() ? focusMessageId.trim() : null;
  if (
    snapshot.teamId === teamId &&
    snapshot.sessionId === sessionId &&
    snapshot.focusMessageId === nextFocus
  ) {
    return;
  }
  snapshot = { teamId, sessionId, focusMessageId: nextFocus };
  emit();
  void saveLastSplitSessionId(teamId, sessionId);
}

export function clearSplitSession(teamId?: string): void {
  if (teamId && snapshot.teamId !== teamId) return;
  if (snapshot === EMPTY_SNAPSHOT) return;
  snapshot = EMPTY_SNAPSHOT;
  emit();
}
