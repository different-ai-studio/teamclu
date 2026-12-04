import * as React from "react";
import { useShallow } from "zustand/react/shallow";
import {
  isStreamInterruptible,
  selectStreamsForSession,
  streamEntryKey,
  useV2StreamingStore,
  type AgentStreamEntry,
} from "@/stores/v2-streaming-store";

const EMPTY_STREAMS: AgentStreamEntry[] = [];
const EMPTY_OUTLINE: unknown[] = [];

/**
 * Turn counter baked into `streamId` (`…::stream-N`). Token deltas do not
 * change it, so it is a stable "who started first" key. `lastUpdate` is not:
 * `selectStreamsForSession` sorts by it for transcript chronology, and that
 * order flips whenever two agents stream at once.
 */
function streamOrdinal(streamId: string): number {
  const match = /stream-(\d+)$/.exec(streamId);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function compareStreamStart(a: AgentStreamEntry, b: AgentStreamEntry): number {
  const byStart = streamOrdinal(a.streamId) - streamOrdinal(b.streamId);
  if (byStart !== 0) return byStart;
  if (a.actorId !== b.actorId) return a.actorId < b.actorId ? -1 : 1;
  const aArchive = "archiveId" in a ? String(a.archiveId) : "";
  const bArchive = "archiveId" in b ? String(b.archiveId) : "";
  if (aArchive === bArchive) return 0;
  return aArchive < bArchive ? -1 : 1;
}

/**
 * Live dock rows, one per actor, in the order their current turns started.
 * A later token must not move a row. Transcript order stays on
 * `selectStreamsForSession`.
 */
export function interruptibleStreamsInDockOrder(
  entries: readonly AgentStreamEntry[],
): AgentStreamEntry[] {
  const byActor = new Map<string, AgentStreamEntry>();
  for (const entry of entries) {
    if (!isStreamInterruptible(entry)) continue;
    const prev = byActor.get(entry.actorId);
    if (!prev || streamOrdinal(entry.streamId) >= streamOrdinal(prev.streamId)) {
      byActor.set(entry.actorId, entry);
    }
  }
  return [...byActor.values()].sort(compareStreamStart);
}

/**
 * The parts of a session's streams that the chat column derives from: which
 * entries exist and in what order, whether each is live, its phase, its plan
 * and its pending permissions. Text deltas only touch `outputText`/
 * `thinkingText`/`parts`/`lastUpdate` and keep these references, so they
 * leave the outline shallow-equal. Walk in stream-start order: `lastUpdate`
 * order would reshuffle the outline every time a second agent streams.
 * `turnPhase` is included because the dock hides on phase alone — `active`
 * may already be false.
 */
export function selectSessionStreamOutline(
  state: ReturnType<typeof useV2StreamingStore.getState>,
  sessionId: string,
): unknown[] {
  const out: unknown[] = [];
  const entries = selectStreamsForSession(state, sessionId).slice().sort(compareStreamStart);
  for (const e of entries) {
    out.push(
      "archiveId" in e ? e.archiveId : null,
      e.streamId,
      e.actorId,
      e.active,
      e.turnPhase ?? null,
      e.errorMessage,
      e.offlineInterruptedAt ?? null,
      e.planEntries,
      e.pendingPermissionsByRequestId,
    );
  }
  return out;
}

/**
 * Every stream entry for a session (archived + current), re-rendering the
 * caller only when the outline changes — not on every text delta.
 *
 * The returned entries are snapshots: their text is stale between outline
 * changes. Live text is read where it is drawn, through `useLiveStreamEntry`.
 * Subscribing a whole chat column to `revisionBySession` re-rendered it, and
 * the composer below it, on every frame of a reply.
 */
export function useSessionStreams(sessionId: string | null): AgentStreamEntry[] {
  // Revision is the store's coalesced per-session change signal; reuse the last
  // outline until it moves so a delta does not re-sort the session's entries.
  const cache = React.useRef<{
    sessionId: string | null;
    revision: number;
    outline: unknown[];
  } | null>(null);
  const outline = useV2StreamingStore(
    useShallow((s) => {
      if (!sessionId) return EMPTY_OUTLINE;
      const revision = s.revisionBySession[sessionId] ?? 0;
      const hit = cache.current;
      if (hit && hit.sessionId === sessionId && hit.revision === revision) {
        return hit.outline;
      }
      const next = selectSessionStreamOutline(s, sessionId);
      cache.current = { sessionId, revision, outline: next };
      return next;
    }),
  );
  return React.useMemo(
    () =>
      sessionId
        ? selectStreamsForSession(useV2StreamingStore.getState(), sessionId)
        : EMPTY_STREAMS,
    // outline is the change signal for the getState() read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [outline, sessionId],
  );
}

/** One actor's current live entry, re-rendering on each of its deltas. */
export function useLiveStreamEntry(
  sessionId: string | null | undefined,
  actorId: string | null | undefined,
): AgentStreamEntry | undefined {
  return useV2StreamingStore((s) =>
    sessionId && actorId ? s.byKey[streamEntryKey(sessionId, actorId)] : undefined,
  );
}
