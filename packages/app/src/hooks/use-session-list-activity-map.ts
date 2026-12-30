import * as React from "react";
import { useSessionStore } from "@/stores/session-store";
import {
  selectSessionParentLinks,
} from "@/lib/session/session-parent-links";
import { buildSessionListActivityMap } from "@/lib/session/session-list-activity";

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
  return React.useMemo(
    () =>
      buildSessionListActivityMap({
        sessions: sessionParentLinks,
        activeSessionId,
        sessionStatuses,
        pendingQuestionIdsBySession,
        pendingQuestions,
        // The v1 streaming store is gone; live turns are reported by
        // useV2StreamingStore readers.
        streamingMessageId: null,
        streamingChildSessionIds: [],
      }),
    [
      activeSessionId,
      sessionParentLinks,
      pendingQuestionIdsBySession,
      pendingQuestions,
      sessionStatuses,
    ],
  );
}
