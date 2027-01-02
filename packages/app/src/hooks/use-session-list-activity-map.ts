import * as React from "react";
import { useActorPresenceStore } from "@/stores/actor-presence-store";
import { useRuntimeStateStore } from "@/stores/runtime-state-store";
import { useSessionStore } from "@/stores/session-store";
import {
  isStreamInterruptible,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";
import { selectSessionParentLinks } from "@/lib/session/session-parent-links";
import {
  actorPresenceFingerprint,
  buildSessionListActivityMap,
  isLiveStreamStaleForSessionList,
  runtimeActivityFingerprint,
  streamingActivityFingerprint,
} from "@/lib/session/session-list-activity";

const STALE_SWEEP_INTERVAL_MS = 10_000;

function evaluateStaleStreams(now: number): {
  staleKey: string;
  hasUnexpiredStream: boolean;
} {
  const byKey = useV2StreamingStore.getState().byKey;
  const entries = Object.entries(byKey);
  if (entries.length === 0) {
    return { staleKey: "", hasUnexpiredStream: false };
  }
  const byRuntimeId = useRuntimeStateStore.getState().byRuntimeId;
  const byActorId = useActorPresenceStore.getState().byActorId;
  const stale: string[] = [];
  let hasUnexpiredStream = false;

  for (const [key, entry] of entries) {
    if (entry.offlineInterruptedAt != null || !isStreamInterruptible(entry)) {
      continue;
    }
    const presence = byActorId[entry.actorId];
    if (presence && !presence.online) continue;

    if (isLiveStreamStaleForSessionList(entry, byRuntimeId, now)) {
      stale.push(key);
    } else {
      hasUnexpiredStream = true;
    }
  }

  stale.sort();
  return { staleKey: stale.join("|"), hasUnexpiredStream };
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

  // Re-evaluate stale-stream detection periodically only while an unexpired
  // live stream exists; stop ticking once all streams settle or expire.
  const [staleKey, setStaleKey] = React.useState(() =>
    streamingKey ? evaluateStaleStreams(Date.now()).staleKey : "",
  );
  React.useEffect(() => {
    if (!streamingKey) {
      setStaleKey((prev) => (prev === "" ? prev : ""));
      return;
    }
    const initial = evaluateStaleStreams(Date.now());
    setStaleKey((prev) => (prev === initial.staleKey ? prev : initial.staleKey));
    if (!initial.hasUnexpiredStream) return;

    const timer = window.setInterval(() => {
      const next = evaluateStaleStreams(Date.now());
      setStaleKey((prev) => (prev === next.staleKey ? prev : next.staleKey));
      if (!next.hasUnexpiredStream) {
        window.clearInterval(timer);
      }
    }, STALE_SWEEP_INTERVAL_MS);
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
