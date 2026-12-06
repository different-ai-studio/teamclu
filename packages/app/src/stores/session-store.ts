import { create } from "zustand";
import type { Message } from "@/lib/proto/teamclu_pb";
import type {
  PendingPermissionEntry,
  PendingQuestionState,
  Question,
  QueuedMessage,
  Session,
  SessionErrorEvent,
  SessionStatusInfo,
} from "./session-types";
import { useSessionMessageStore } from "./session-message-store";
import { useSessionListStore, type SessionListEntry } from "./session-list-store";
import { useSessionSelectionStore } from "./session-selection-store";
import { useComposerDraftStore } from "./composer-draft-store";
import { useCurrentTeamStore } from "./current-team";
import { answersRecordFromOrdered } from "@/lib/teamclu/question-settlement";
import { isColdSessionError, QuestionNoLongerPendingError } from "@/lib/teamclu/runtime-command";

// ────────────────────────────────────────────────────────────────────
// Session store.
//
// The v2 stores own the session list (useSessionListStore), the selection
// (useSessionSelectionStore) and the message log (useSessionMessageStore).
// This store mirrors the slices of those that older chat consumers still read
// through one hook, and hosts the small amount of chat state that has no v2
// home yet: turn errors and the `question` tool queue. The composer draft
// lives in useComposerDraftStore, one entry per session.
//
// Every field is typed. There is no index signature and no `any`: a consumer
// that reads a field which does not exist here fails to compile instead of
// silently reading `undefined`.
// ────────────────────────────────────────────────────────────────────

/** Q&A snapshot kept per tool call so Process cards stay populated after the answer. */
export interface AnsweredQuestionSnapshot {
  questions: Question[];
  answers: Record<string, string>;
  /** Actor id, or a display name when the answer came from a chat channel. */
  answeredBy?: string;
  rejected?: boolean;
}

export interface QuestionPeerSettlement {
  questionId: string;
  toolCallId: string;
  /** One array of selected labels per question, in order. */
  answers: string[][];
  answeredBy: string;
  rejected: boolean;
}

export interface SessionState {
  // ── Mirrors of the v2 stores. Write to the source, never here. ──
  /** Mirror of useSessionMessageStore.messages. */
  messages: Record<string, Message[]>;
  /** Mirror of useSessionMessageStore.messageRefreshTrigger. Bumped by
   * reloadActiveSessionMessages so the App.tsx history loader can detect a
   * user-driven refresh and force a full pull. */
  messageRefreshTrigger: number;
  /** Mirror of useSessionSelectionStore.activeSessionId. */
  activeSessionId: string | null;
  /** Mirror of useSessionSelectionStore.currentSessionId. */
  currentSessionId: string | null;
  /** Mirror of useSessionListStore.rows adapted to the legacy Session shape
   * (`messages` is always empty and `parentID` always unset: the list store
   * carries neither). */
  sessions: Session[];
  /** Mirror of useSessionListStore.loading; loadSessions also drives it. */
  isLoading: boolean;

  // ── State hosted only here ──
  /** Plain error banner text shown above the composer. */
  error: string | null;
  /** Session the plain error belongs to, so other sessions do not show it. */
  errorSessionId: string | null;
  /** Structured agent-turn error rendered as a SessionErrorAlert bubble. */
  sessionError: SessionErrorEvent | null;
  /** Open `question` tool prompts (question.asked), newest last. */
  pendingQuestions: PendingQuestionState[];
  answeredQuestionsByToolCallId: Record<string, AnsweredQuestionSnapshot>;
  /** Legacy permission.asked queue. Nothing produces entries any more: the v2
   * ACP path keeps permissions in useV2StreamingStore.pendingPermissionsByRequestId.
   * Kept typed because the legacy approval components and their tests still
   * read it; retire together with them. */
  pendingPermissions: PendingPermissionEntry[];
  /** Composer queue shown while an agent turn is running. Nothing produces
   * entries since the pre-outbox send path was removed. */
  messageQueue: QueuedMessage[];
  /** Per-session runtime status consumed by the sidebar activity map. No producer today. */
  sessionStatuses: Record<string, SessionStatusInfo | undefined>;
  /** Question ids per session consumed by the sidebar activity map. No producer today. */
  pendingQuestionIdsBySession: Record<string, string[] | undefined>;

  // ── Actions ──
  setCurrent: (sid: string | null) => void;
  appendMessage: (sid: string, msg: Message) => void;
  setMessages: (sid: string, msgs: Message[]) => void;
  currentMessages: () => Message[];
  /** The mirrored row for currentSessionId (falling back to activeSessionId). */
  getActiveSession: () => Session | null;
  setActiveSession: (sid: string | null) => Promise<void>;
  loadSessions: (workspacePath?: string) => Promise<void>;
  resetSessions: () => void;
  reloadActiveSessionMessages: () => Promise<void>;
  /** Returns false when the server rejects the archive. Local cleanup runs only after it accepts. */
  archiveSession: (sid: string) => Promise<boolean>;
  toggleSessionPinned: (sid: string) => void;
  /** Briefly mark a session as freshly created in the sidebar. Auto-clears after ttlMs. */
  addHighlightedSession: (sid: string, ttlMs?: number) => void;
  setError: (msg: string | null, sid?: string | null) => void;
  /** Show a structured error alert (SessionErrorAlert) in a session's thread. */
  setSessionErrorEvent: (event: SessionErrorEvent) => void;
  clearSessionError: () => void;
  removeFromQueue: (id: string) => void;
  /** Legacy pending-permission UI entry point; the v2 path replies directly. */
  replyPermission: (
    permissionId: string,
    decision: "allow" | "deny" | "always",
  ) => Promise<import("@/lib/teamclu/reply-acp-permission").PermissionReplyResult>;
  addPendingQuestion: (question: PendingQuestionState) => void;
  resolveQuestion: (questionId: string) => void;
  /** Drop every open question one agent asked in a session (its attachment is gone). */
  dropQuestionsForAgent: (sessionId: string, agentActorId: string) => void;
  /**
   * Apply a `question_replied` / `question_rejected` event. The daemon
   * broadcasts it after the first answer wins, so every client drops the
   * card and shows the same result.
   */
  settleQuestionFromPeer: (settlement: QuestionPeerSettlement) => void;
  answerQuestion: (answers: Record<string, string | string[]>, questionId?: string) => Promise<void>;
  skipQuestion: (questionId?: string) => Promise<void>;
}

function localAnsweredBy(): string {
  return useCurrentTeamStore.getState().currentMember?.id?.trim() ?? "";
}

function snapshotFromLocal(
  questions: Question[],
  answers: Record<string, string | string[]>,
  rejected: boolean,
): AnsweredQuestionSnapshot {
  const answeredBy = localAnsweredBy();
  return {
    questions,
    answers: displayAnswers(answers),
    ...(answeredBy ? { answeredBy } : {}),
    ...(rejected ? { rejected: true } : {}),
  };
}

/** Multi-select rows become one display string. A plain string is kept, including "". */
function displayAnswers(answers: Record<string, string | string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (Array.isArray(value)) {
      const text = value.map((item) => item.trim()).filter(Boolean).join(", ");
      if (text) out[key] = text;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** One row per question. A string is a single pick; an array is every pick, in click order. */
function orderAnswers(
  questions: Question[],
  answers: Record<string, string | string[]>,
): string[][] {
  return questions.map((q, idx) => {
    const key = q.id || String(idx);
    const answer = answers[key];
    if (Array.isArray(answer)) {
      return answer.map((item) => item.trim()).filter((item) => item.length > 0);
    }
    return answer ? [answer] : [];
  });
}

/** The answer as a chat message, one `question：answer` line per answered question. */
function answerDraftText(questions: Question[], ordered: string[][]): string {
  const lines: string[] = [];
  questions.forEach((q, idx) => {
    const picks = ordered[idx] ?? [];
    if (picks.length === 0) return;
    const label = q.header?.trim() || q.question?.trim() || `#${idx + 1}`;
    lines.push(`${label}：${picks.join("、")}`);
  });
  return lines.join("\n");
}

/**
 * The daemon holds no attachment for the question's session, so the agent is
 * not waiting on it any more and never will be: its pending dialog went with
 * the attachment. Drop the card, close the turn when the retain agrees the
 * attachment is gone, and keep the answer in the composer so it can be sent
 * as a normal message, which resumes the session.
 */
async function abandonColdQuestion(pending: PendingQuestionState, draftText: string) {
  useSessionStore.getState().resolveQuestion(pending.questionId);
  const sessionId = pending.sessionId ?? "";
  const agentActorId = pending.agentActorId ?? "";
  const { isSessionAttached, releaseDetachedTurn } = await import(
    "@/lib/teamclu/detached-attachment"
  );
  if (agentActorId && !isSessionAttached(agentActorId, sessionId)) {
    releaseDetachedTurn(sessionId, agentActorId, "question.cold");
  }
  if (sessionId && draftText) {
    const drafts = useComposerDraftStore.getState();
    const existing = drafts.text(sessionId).trim();
    drafts.setText(sessionId, existing ? `${existing}\n${draftText}` : draftText);
  }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  // ── mirrors ────────────────────────────────────────────────────────
  messages: {},
  messageRefreshTrigger: 0,
  activeSessionId: null,
  currentSessionId: null,
  sessions: [],
  isLoading: false,

  // ── hosted state ───────────────────────────────────────────────────
  error: null,
  errorSessionId: null,
  sessionError: null,
  pendingQuestions: [],
  answeredQuestionsByToolCallId: {},
  pendingPermissions: [],
  messageQueue: [],
  sessionStatuses: {},
  pendingQuestionIdsBySession: {},

  // ── delegations to the v2 stores ───────────────────────────────────
  setCurrent: (sid) => {
    useSessionSelectionStore.getState().setCurrent(sid);
  },
  appendMessage: (sid, msg) => useSessionMessageStore.getState().appendMessage(sid, msg),
  setMessages: (sid, msgs) => useSessionMessageStore.getState().setMessages(sid, msgs),
  currentMessages: () => useSessionMessageStore.getState().currentMessages(),
  getActiveSession: () => {
    const sid = get().currentSessionId ?? get().activeSessionId;
    if (!sid) return null;
    return get().sessions.find((s) => s.id === sid) ?? null;
  },
  setActiveSession: async (sid) => {
    await useSessionSelectionStore.getState().setActiveSession(sid);
  },
  loadSessions: async () => {
    await useSessionListStore.getState().load();
  },
  reloadActiveSessionMessages: async () => {
    await useSessionMessageStore.getState().reloadActiveSessionMessages();
  },
  resetSessions: () => {
    useSessionSelectionStore.getState().clearActiveSession();
    set({ sessions: [] });
  },
  archiveSession: async (id) => {
    const wasActiveSession = useSessionSelectionStore.getState().activeSessionId === id;
    const archived = await useSessionListStore.getState().archiveSession(id);
    if (!archived) return false;
    try {
      if (wasActiveSession) {
        await useSessionSelectionStore.getState().setActiveSession(null);
      }
      useComposerDraftStore.getState().clear(id);
      set((state) => ({
        pendingQuestions: state.pendingQuestions.filter((q) => q.sessionId !== id),
        pendingPermissions: state.pendingPermissions.filter(
          (entry) =>
            entry.childSessionId !== id &&
            entry.permission.sessionID !== id &&
            entry.ownerSessionId !== id,
        ),
        sessionError: wasActiveSession ? null : state.sessionError,
      }));
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : "Failed to archive session",
      });
    }
    return true;
  },
  toggleSessionPinned: (sid) => {
    const teamId = useCurrentTeamStore.getState().team?.id ?? null;
    useSessionListStore.getState().toggleSessionPinned(sid, teamId);
  },
  addHighlightedSession: (sid, ttlMs = 4000) => {
    useSessionListStore.getState().addHighlightedSession(sid, ttlMs);
  },

  // ── hosted state actions ───────────────────────────────────────────
  setError: (msg, sid) => set({ error: msg, errorSessionId: sid ?? null }),
  setSessionErrorEvent: (event) =>
    set({ sessionError: event, errorSessionId: event?.sessionId ?? null }),
  clearSessionError: () => set({ sessionError: null, errorSessionId: null }),
  removeFromQueue: (id) =>
    set((state) => ({ messageQueue: state.messageQueue.filter((m) => m.id !== id) })),

  replyPermission: async (permissionId, decision) => {
    const { replyPermissionById } = await import("@/lib/teamclu/reply-acp-permission");
    return replyPermissionById(permissionId, decision);
  },

  // ── opencode `question` tool ─────────────────────────────────────
  // question.asked arrives as a `question_asked` raw acp event
  // (MqttLiveWiring), parsed into PendingQuestionState; QuestionCard renders
  // on the tool call and answers route back over the runtime command topic.
  addPendingQuestion: (question) =>
    set((s) => ({
      pendingQuestions: [
        ...s.pendingQuestions.filter((q) => q.questionId !== question.questionId),
        question,
      ],
    })),
  resolveQuestion: (questionId) =>
    set((s) => ({
      pendingQuestions: s.pendingQuestions.filter((q) => q.questionId !== questionId),
    })),
  settleQuestionFromPeer: (settlement) => {
    if (!settlement.questionId) return;
    const pending = get().pendingQuestions.find((q) => q.questionId === settlement.questionId);
    const toolCallId = settlement.toolCallId || pending?.toolCallId || "";
    if (toolCallId) {
      const existing = get().answeredQuestionsByToolCallId[toolCallId];
      const questions =
        pending?.questions?.length ? pending.questions : (existing?.questions ?? []);
      const incoming = settlement.answers.some((row) => row.some((label) => label.trim()));
      const answers = settlement.rejected
        ? {}
        : incoming
          ? answersRecordFromOrdered(questions, settlement.answers)
          : (existing?.answers ?? {});
      set((s) => ({
        answeredQuestionsByToolCallId: {
          ...s.answeredQuestionsByToolCallId,
          [toolCallId]: {
            questions,
            answers,
            ...(settlement.answeredBy ? { answeredBy: settlement.answeredBy } : {}),
            ...(settlement.rejected ? { rejected: true } : {}),
          },
        },
      }));
    }
    get().resolveQuestion(settlement.questionId);
  },
  dropQuestionsForAgent: (sessionId, agentActorId) =>
    set((s) => {
      const pendingQuestions = s.pendingQuestions.filter(
        (q) => q.sessionId !== sessionId || q.agentActorId !== agentActorId,
      );
      return pendingQuestions.length === s.pendingQuestions.length ? s : { pendingQuestions };
    }),
  answerQuestion: async (answers, questionId) => {
    const pending = get().pendingQuestions.find(
      (q) => !questionId || q.questionId === questionId,
    );
    if (!pending) {
      console.warn("[answerQuestion] no pending question", questionId);
      return;
    }
    const list: Question[] = Array.isArray(pending.questions) ? pending.questions : [];
    const ordered = orderAnswers(list, answers);
    const { answerAcpQuestion } = await import("@/lib/teamclu/answer-question");
    try {
      await answerAcpQuestion({
        sessionId: pending.sessionId ?? "",
        agentActorId: pending.agentActorId ?? "",
        requestId: pending.questionId,
        answers: ordered,
      });
    } catch (error) {
      if (!isColdSessionError(error)) throw error;
      const draftText = answerDraftText(list, ordered);
      await abandonColdQuestion(pending, draftText);
      throw new QuestionNoLongerPendingError(pending.sessionId ?? "", draftText);
    }
    // A peer (or our own echo) may have settled this while the command was
    // in flight. Their snapshot is the one the daemon accepted.
    if (!get().pendingQuestions.some((q) => q.questionId === pending.questionId)) return;
    set((s) => ({
      answeredQuestionsByToolCallId: {
        ...s.answeredQuestionsByToolCallId,
        [pending.toolCallId]: snapshotFromLocal(list, answers, false),
      },
    }));
    get().resolveQuestion(pending.questionId);
  },
  skipQuestion: async (questionId) => {
    const pending = get().pendingQuestions.find(
      (q) => !questionId || q.questionId === questionId,
    );
    if (!pending) return;
    const list: Question[] = Array.isArray(pending.questions) ? pending.questions : [];
    const { answerAcpQuestion } = await import("@/lib/teamclu/answer-question");
    try {
      await answerAcpQuestion({
        sessionId: pending.sessionId ?? "",
        agentActorId: pending.agentActorId ?? "",
        requestId: pending.questionId,
        answers: [],
        reject: true,
      });
    } catch (error) {
      if (!isColdSessionError(error)) throw error;
      // Skipping a question nobody is waiting on any more is already done.
      await abandonColdQuestion(pending, "");
      return;
    }
    if (!get().pendingQuestions.some((q) => q.questionId === pending.questionId)) return;
    set((s) => ({
      answeredQuestionsByToolCallId: {
        ...s.answeredQuestionsByToolCallId,
        [pending.toolCallId]: snapshotFromLocal(list, {}, true),
      },
    }));
    get().resolveQuestion(pending.questionId);
  },
}));

// ── Mirrors ──────────────────────────────────────────────────────────

/** Adapt a v2 SessionListEntry to the legacy Session shape consumers read. */
function adaptSessionRow(r: SessionListEntry): Session {
  const ts = r.last_message_at ? new Date(r.last_message_at) : new Date(0);
  return {
    id: r.id,
    title: r.title,
    messages: [],
    updatedAt: ts,
    createdAt: ts,
    ideaId: r.idea_id ?? null,
    source: (r.source as Session["source"] | null | undefined) ?? undefined,
    cronJobId: r.cron_job_id ?? null,
  };
}

// Only push when values actually changed to avoid re-render cascades.
useSessionListStore.subscribe((state, prev) => {
  const updates: Partial<SessionState> = {};
  if (state.rows !== prev.rows) updates.sessions = state.rows.map(adaptSessionRow);
  if (state.loading !== prev.loading) updates.isLoading = state.loading;
  if (Object.keys(updates).length > 0) {
    useSessionStore.setState(updates);
  }
});
{
  const initial = useSessionListStore.getState();
  useSessionStore.setState({
    sessions: initial.rows.map(adaptSessionRow),
    isLoading: initial.loading,
  });
}

useSessionSelectionStore.subscribe((state, prev) => {
  if (
    state.activeSessionId === prev.activeSessionId &&
    state.currentSessionId === prev.currentSessionId
  ) {
    return;
  }
  useSessionStore.setState({
    activeSessionId: state.activeSessionId,
    currentSessionId: state.currentSessionId,
  });
});
{
  const initial = useSessionSelectionStore.getState();
  useSessionStore.setState({
    activeSessionId: initial.activeSessionId,
    currentSessionId: initial.currentSessionId,
  });
}

useSessionMessageStore.subscribe((state, prev) => {
  if (
    state.messages === prev.messages &&
    state.messageRefreshTrigger === prev.messageRefreshTrigger
  ) {
    return;
  }
  useSessionStore.setState({
    messages: state.messages,
    messageRefreshTrigger: state.messageRefreshTrigger,
  });
});
{
  const initial = useSessionMessageStore.getState();
  useSessionStore.setState({
    messages: initial.messages,
    messageRefreshTrigger: initial.messageRefreshTrigger,
  });
}
