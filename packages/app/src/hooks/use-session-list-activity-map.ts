import * as React from "react";
import { useActorPresenceStore } from "@/stores/actor-presence-store";
import { useRuntimeStateStore } from "@/stores/runtime-state-store";
import { useSessionStore } from "@/stores/session-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";
import { selectSessionParentLinks } from "@/lib/session/session-parent-links";
import {
  actorPresenceFingerprint,
  buildSessionListActivityMap,
  runtimeActivityFingerprint,
  streamingActivityFingerprint,
} from "@/lib/session/session-list-activity";
import { findStaleLiveStreams } from "@/lib/stream/stale-stream-recovery";

const STALE_SWEEP_INTERVAL_MS = 10_000;

function computeStaleStreamKey(now: number): string {
  const byKey = useV2StreamingStore.getState().byKey;
  if (Object.keys(byKey).length === 0) return "";
  const byRuntimeId = useRuntimeStateStore.getState().byRuntimeId;
  const byActorId = useActorPresenceStore.getState().byActorId;
  const stale = findStaleLiveStreams({
    byKey,
    byRuntimeId,
    now,
    presenceOf: (actorId) => {
      const entry = byActorId[actorId];
      if (!entry) return { presence: "unknown", offlineSince: null };
      return entry.online
        ? { presence: "online", offlineSince: null }
        : { presence: "offline", offlineSince: entry.lastUpdated };
    },
  });
  if (stale.length === 0) return "";
  return stale
    .map((s) => `${s.sessionId}::${s.actorId}`)
    .sort()
    .join("|");
}

export function useSessionListActivityMap(activeSessionId: string | null) {
  // Parent graph fingerprint — title/preview/message writes must not refresh the list.
  const sessionParentLinksKey = useSessionStore((s) =>
    s.sessions.map((row) => `${row.id}:${row.parentID ?? ""}`).join("|"),
  );
  const sessionParentLinks = React.useMemo(
    () => selectSessionParentLinks(useSessionStore.getState().sessions),
    [sessionParentLinksKey],
  );
  const sessionStatuses = useSessionStore((s) => s.sessionStatuses) || {};
  const pendingQuestionIdsBySession =
    useSessionStore((s) => s.pendingQuestionIdsBySession) || {};
  const pendingQuestions = useSessionStore((s) => s.pendingQuestions) || [];

  // Compact fingerprints keep text-delta churn from re-rendering the list.
  const runtimeKey = useRuntimeStateStore((s) =>
    runtimeActivityFingerprint(s.byRuntimeId),
  );
  const streamingKey = useV2StreamingStore((s) =>
    streamingActivityFingerprint(s.byKey),
  );
  const presenceKey = useActorPresenceStore((s) =>
    actorPresenceFingerprint(s.byActorId),
  );

  // Re-evaluate stale-stream detection periodically only while a stream is live.
  const [staleKey, setStaleKey] = React.useState(() =>
    streamingKey ? computeStaleStreamKey(Date.now()) : "",
  );
  React.useEffect(() => {
    if (!streamingKey) {
      setStaleKey((prev) => (prev === "" ? prev : ""));
      return;
    }
    const sync = () => {
      const next = computeStaleStreamKey(Date.now());
      setStaleKey((prev) => (prev === next ? prev : next));
    };
    sync();
    const timer = window.setInterval(sync, STALE_SWEEP_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [streamingKey, runtimeKey, presenceKey]);

  return React.useMemo(
    () =>
      buildSessionListActivityMap({
        sessions: sessionParentLinks,
        activeSessionId,
        sessionStatuses,
        pendingQuestionIdsBySession,
        pendingQuestions,
        runtimeById: useRuntimeStateStore.getState().byRuntimeId,
        streamingByKey: useV2StreamingStore.getState().byKey,
        actorPresenceById: useActorPresenceStore.getState().byActorId,
        now: Date.now(),
      }),
    [
      activeSessionId,
      sessionParentLinks,
      pendingQuestionIdsBySession,
      pendingQuestions,
      sessionStatuses,
      runtimeKey,
      streamingKey,
      presenceKey,
      staleKey,
    ],
  );
}
