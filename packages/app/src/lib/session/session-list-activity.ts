import { AgentStatus } from "@/lib/proto/amux_pb";
import {
  classifySessionListKind,
  type SessionListKind,
} from "@/lib/session/session-list-kind";
import { isTerminalAgentStatus } from "@/lib/stream/live-agent-stream";
import { STREAM_SILENCE_RECOVERY_MS } from "@/lib/stream/stale-stream-recovery";
import {
  resolveSessionAttachmentEntry,
  type RuntimeStateEntry,
} from "@/stores/runtime-state-store";
import type {
  PendingQuestionState,
  Session,
  SessionStatusInfo,
  ToolCall,
} from "@/stores/session-types";
import {
  isStreamInterruptible,
  type AgentStreamEntry,
} from "@/stores/v2-streaming-store";

export type SessionActivityState = "running" | "waiting";
export type SessionActivityKind = "streaming" | "retry" | "question";
export type SessionActivityPhase =
  | "starting"
  | "thinking"
  | "tool"
  | "responding"
  | "working";

export interface SessionListActivity {
  state: SessionActivityState;
  kind: SessionActivityKind;
  count?: number;
  /** Execution stage when state === "running". */
  phase?: SessionActivityPhase;
  /** Concise active tool label when phase === "tool". */
  toolName?: string;
  /** Deduplicated agent actor IDs currently active or waiting in this session. */
  actorIds?: string[];
}

export type KindActivityCounts = {
  running: number;
  question: number;
  retry: number;
};

export type ActivityByKind = Record<SessionListKind, KindActivityCounts>;

type SessionStatusesById = Record<string, SessionStatusInfo | undefined>;
type PendingQuestionIdsBySession = Record<string, string[] | undefined>;
type ActorPresenceMap = Record<
  string,
  { online: boolean; lastUpdated: number } | undefined
>;

const PHASE_PRIORITY: Record<SessionActivityPhase, number> = {
  working: 1,
  starting: 2,
  thinking: 3,
  responding: 4,
  tool: 5,
};

const KNOWN_TOOL_LABELS: Record<string, string> = {
  bash: "Bash",
  shell: "Bash",
  terminal: "Bash",
  execute: "Bash",
  read: "Read",
  read_file: "Read",
  edit: "Edit",
  edit_file: "Edit",
  apply_patch: "Edit",
  applypatch: "Edit",
  write: "Write",
  write_file: "Write",
  grep: "Grep",
  glob: "Glob",
  find: "Find",
  web_search: "Web Search",
  websearch: "Web Search",
  web_fetch: "Web Fetch",
  webfetch: "Web Fetch",
  task: "Subagent",
  todo_write: "Todo",
  todowrite: "Todo",
};

const KIND_FALLBACK_LABELS: Record<string, string> = {
  execute: "Bash",
  read: "Read",
  edit: "Edit",
  fetch: "Web",
  delete: "Delete",
  move: "Move",
  think: "Think",
};

function stripToolPrefix(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.startsWith("mcp__")) {
    const parts = trimmed.split("__").filter(Boolean);
    if (parts.length >= 3) {
      return parts.slice(2).join("__");
    }
  } else if (trimmed.includes("/")) {
    const tail = trimmed.split("/").pop()?.trim();
    if (tail) return tail;
  }
  return trimmed;
}

export function formatActivityToolName(
  call: Pick<ToolCall, "name" | "toolKind">,
): string {
  const raw = stripToolPrefix(call.name || "");
  const lower = raw.toLowerCase();
  if (lower && KNOWN_TOOL_LABELS[lower]) {
    return KNOWN_TOOL_LABELS[lower];
  }
  if (raw && lower !== "other" && lower !== "unknown") {
    return raw;
  }
  const kind = (call.toolKind || "").trim().toLowerCase();
  if (kind && KIND_FALLBACK_LABELS[kind]) {
    return KIND_FALLBACK_LABELS[kind];
  }
  return raw || "Tool";
}

function findActiveToolCall(entry: AgentStreamEntry): ToolCall | undefined {
  const calls = entry.toolCalls ?? [];
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call.status !== "calling" && call.status !== "waiting") continue;
    const shortLower = stripToolPrefix(call.name || "").toLowerCase();
    if (shortLower === "question") continue;
    return call;
  }
  return undefined;
}

export function extractStreamActivityDetail(entry: AgentStreamEntry): {
  phase: SessionActivityPhase;
  toolName?: string;
} {
  const activeTool = findActiveToolCall(entry);
  if (activeTool) {
    return {
      phase: "tool",
      toolName: formatActivityToolName(activeTool),
    };
  }
  if (/\S/.test(entry.outputText) || entry.turnPhase === "awaiting_reply") {
    return { phase: "responding" };
  }
  return { phase: "thinking" };
}

function hasToolCallInFlight(entry: AgentStreamEntry): boolean {
  return (entry.toolCalls ?? []).some(
    (call) => call.status === "calling" || call.status === "waiting",
  );
}

/**
 * Determine whether an interruptible stream entry is stale for session-list
 * display. Unlike `findStaleLiveStreams` (which gates `active: true` for chat
 * recovery), this also checks `active: false` entries left behind by
 * `finalize()` so an orphaned finalized turn can never spin forever.
 */
export function isLiveStreamStaleForSessionList(
  entry: AgentStreamEntry,
  runtimeById: Record<string, RuntimeStateEntry>,
  now: number,
  silenceMs = STREAM_SILENCE_RECOVERY_MS,
): boolean {
  const runtime = resolveSessionAttachmentEntry(
    entry.actorId,
    entry.sessionId,
    runtimeById,
  );

  if (
    runtime &&
    isTerminalAgentStatus(runtime.info.status) &&
    runtime.statusChangedAt > entry.lastUpdate
  ) {
    return true;
  }

  if (runtime?.info.status === AgentStatus.ACTIVE) return false;
  if (entry.active && hasToolCallInFlight(entry)) return false;
  return now - entry.lastUpdate > silenceMs;
}

function mergeActorIds(
  a?: string[],
  b?: string[],
): string[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const set = new Set<string>();
  if (a) {
    for (const id of a) {
      if (id) set.add(id);
    }
  }
  if (b) {
    for (const id of b) {
      if (id) set.add(id);
    }
  }
  if (set.size === 0) return undefined;
  return [...set].sort();
}

function resolveSessionActivityOwnerFromMap(
  sessionId: string | undefined | null,
  byId: ReadonlyMap<string, Pick<Session, "id" | "parentID">>,
  fallbackSessionId?: string | null,
): string | null {
  const startingId = sessionId || fallbackSessionId || null;
  if (!startingId) return null;

  let currentId: string | null = startingId;
  const seen = new Set<string>();

  while (currentId) {
    if (seen.has(currentId)) return currentId;
    seen.add(currentId);

    const session = byId.get(currentId);
    if (!session?.parentID) return currentId;
    currentId = session.parentID;
  }

  return fallbackSessionId || startingId;
}

export function resolveSessionActivityOwner(
  sessionId: string | undefined | null,
  sessions: Pick<Session, "id" | "parentID">[],
  fallbackSessionId?: string | null,
): string | null {
  return resolveSessionActivityOwnerFromMap(
    sessionId,
    new Map(sessions.map((session) => [session.id, session])),
    fallbackSessionId,
  );
}

function pickHigherPriority(
  current: SessionListActivity | undefined,
  next: SessionListActivity,
): SessionListActivity {
  if (!current) return next;
  const actorIds = mergeActorIds(current.actorIds, next.actorIds);

  if (current.state === "waiting") {
    if (next.state === "waiting") {
      const preferNextKind =
        current.kind !== "question" && next.kind === "question";
      const base = preferNextKind ? next : current;
      const count =
        current.count != null && next.count != null
          ? Math.max(current.count, next.count)
          : (next.count ?? current.count);
      return {
        ...base,
        ...(count != null ? { count } : {}),
        ...(actorIds ? { actorIds } : {}),
      };
    }
    return actorIds ? { ...current, actorIds } : current;
  }

  if (next.state === "waiting") {
    return actorIds ? { ...next, actorIds } : next;
  }

  // Both running: keep the more specific phase (tool > responding > thinking > starting > working).
  const currentRank = current.phase ? PHASE_PRIORITY[current.phase] : 0;
  const nextRank = next.phase ? PHASE_PRIORITY[next.phase] : 0;
  const chosen = nextRank > currentRank ? next : current;
  return actorIds ? { ...chosen, actorIds } : chosen;
}

function countQuestions(
  questions: PendingQuestionState[],
  sessionId: string,
): number {
  return questions
    .filter((question) => question.sessionId === sessionId)
    .reduce(
      (total, question) => total + Math.max(1, question.questions.length),
      0,
    );
}

function runtimeEntrySessionId(
  compositeKey: string,
  entry: RuntimeStateEntry,
): string {
  const fromInfo = entry.info.runtimeId?.trim();
  if (fromInfo) return fromInfo;
  const sep = compositeKey.indexOf("::");
  return sep > 0 ? compositeKey.slice(sep + 2).trim() : "";
}

export function buildSessionListActivityMap({
  sessions,
  activeSessionId,
  sessionStatuses = {},
  pendingQuestionIdsBySession = {},
  pendingQuestions = [],
  streamingMessageId = null,
  streamingChildSessionIds = [],
  runtimeById = {},
  streamingByKey = {},
  actorPresenceById = {},
  now = Date.now(),
}: {
  sessions: Pick<Session, "id" | "parentID">[];
  activeSessionId: string | null;
  sessionStatuses?: SessionStatusesById;
  pendingQuestionIdsBySession?: PendingQuestionIdsBySession;
  pendingQuestions?: PendingQuestionState[];
  streamingMessageId?: string | null;
  streamingChildSessionIds?: string[];
  runtimeById?: Record<string, RuntimeStateEntry>;
  streamingByKey?: Record<string, AgentStreamEntry>;
  actorPresenceById?: ActorPresenceMap;
  now?: number;
}): Map<string, SessionListActivity> {
  const result = new Map<string, SessionListActivity>();
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));

  const mark = (
    sessionId: string | undefined | null,
    activity: SessionListActivity,
  ) => {
    const owner = resolveSessionActivityOwnerFromMap(
      sessionId,
      sessionsById,
      activeSessionId,
    );
    if (!owner) return;
    result.set(owner, pickHigherPriority(result.get(owner), activity));
  };

  // 1. Global team-wide daemon ActorPresence (covers every attached session,
  //    including background, channel, app, and cron sessions never opened here).
  for (const [key, entry] of Object.entries(runtimeById)) {
    const presence = actorPresenceById[entry.daemonActorId];
    if (presence && !presence.online) continue;

    const sessionId = runtimeEntrySessionId(key, entry);
    if (!sessionId) continue;

    const actorIds = entry.daemonActorId ? [entry.daemonActorId] : undefined;
    const pendingQuestionCount = entry.pendingQuestionCount ?? 0;
    if (pendingQuestionCount > 0) {
      mark(sessionId, {
        state: "waiting",
        kind: "question",
        count: pendingQuestionCount,
        ...(actorIds ? { actorIds } : {}),
      });
    }

    if (entry.info.status === AgentStatus.STARTING) {
      mark(sessionId, {
        state: "running",
        kind: "streaming",
        phase: "starting",
        ...(actorIds ? { actorIds } : {}),
      });
    } else if (entry.info.status === AgentStatus.ACTIVE) {
      mark(sessionId, {
        state: "running",
        kind: "streaming",
        phase: "working",
        ...(actorIds ? { actorIds } : {}),
      });
    }
  }

  // 2. Live streaming store (adds fine-grained phase & tool details for active
  //    and subscribed background sessions, while excluding stale/offline turns).
  for (const entry of Object.values(streamingByKey)) {
    if (entry.offlineInterruptedAt != null) continue;
    if (!isStreamInterruptible(entry)) continue;
    const presence = actorPresenceById[entry.actorId];
    if (presence && !presence.online) continue;
    if (isLiveStreamStaleForSessionList(entry, runtimeById, now)) continue;

    const detail = extractStreamActivityDetail(entry);
    mark(entry.sessionId, {
      state: "running",
      kind: "streaming",
      phase: detail.phase,
      ...(detail.toolName ? { toolName: detail.toolName } : {}),
      ...(entry.actorId ? { actorIds: [entry.actorId] } : {}),
    });
  }

  // 3. Local pending questions (live `question_asked` events on subscribed sessions).
  for (const [sessionId, keys] of Object.entries(pendingQuestionIdsBySession)) {
    if (keys && keys.length > 0) {
      mark(sessionId, {
        state: "waiting",
        kind: "question",
        count: Math.max(1, keys.length),
      });
    }
  }

  for (const question of pendingQuestions) {
    const sessionId = question.sessionId || activeSessionId;
    mark(sessionId, {
      state: "waiting",
      kind: "question",
      count: Math.max(1, countQuestions(pendingQuestions, sessionId || "")),
    });
  }

  // 4. Legacy sessionStatuses / v1 streaming arguments (kept for compatibility).
  for (const [sessionId, status] of Object.entries(sessionStatuses)) {
    if (!status || status.type === "idle") continue;
    mark(sessionId, {
      state: status.type === "retry" ? "waiting" : "running",
      kind: status.type === "retry" ? "retry" : "streaming",
    });
  }

  if (streamingMessageId && activeSessionId) {
    mark(activeSessionId, { state: "running", kind: "streaming" });
  }

  for (const childSessionId of streamingChildSessionIds) {
    mark(childSessionId, { state: "running", kind: "streaming" });
  }

  return result;
}

export function emptyActivityByKind(): ActivityByKind {
  return {
    regular: { running: 0, question: 0, retry: 0 },
    channel: { running: 0, question: 0, retry: 0 },
    app: { running: 0, question: 0, retry: 0 },
    cron: { running: 0, question: 0, retry: 0 },
  };
}

/**
 * Aggregate live running/question/retry counts per session-list kind bucket.
 * Resolves each active session's kind from loaded `rows`, the cross-kind
 * `sessionKindById` index (covering unvisited buckets), or `attentionBySessionId`.
 */
export function aggregateActivityByKind(
  rows: readonly { id: string; source?: string | null; app_id?: string | null }[],
  activityMap: ReadonlyMap<string, SessionListActivity>,
  options?: {
    sessionKindById?: Readonly<Record<string, SessionListKind>>;
    attentionBySessionId?: Readonly<Record<string, { kind: SessionListKind }>>;
  },
): ActivityByKind {
  const out = emptyActivityByKind();
  if (activityMap.size === 0) return out;

  const kindFromRows = new Map<string, SessionListKind>();
  for (const row of rows) {
    if (!activityMap.has(row.id)) continue;
    const kind = classifySessionListKind(row);
    if (kind) kindFromRows.set(row.id, kind);
  }

  const sessionKindById = options?.sessionKindById;
  const attentionBySessionId = options?.attentionBySessionId;

  for (const [sessionId, activity] of activityMap.entries()) {
    const kind =
      kindFromRows.get(sessionId) ??
      sessionKindById?.[sessionId] ??
      attentionBySessionId?.[sessionId]?.kind ??
      null;
    if (!kind) continue;
    if (activity.state === "running") {
      out[kind].running += 1;
    } else if (activity.kind === "question") {
      out[kind].question += 1;
    } else {
      out[kind].retry += 1;
    }
  }
  return out;
}

/**
 * Compact selector fingerprint for `useV2StreamingStore.byKey`.
 * Ignores raw text/thinking length churn and `lastUpdate` ticks so streaming
 * deltas do not re-render the session list 30 times a second.
 */
export function streamingActivityFingerprint(
  byKey: Record<string, AgentStreamEntry>,
): string {
  const keys = Object.keys(byKey);
  if (keys.length === 0) return "";
  keys.sort();
  const parts: string[] = [];
  for (const key of keys) {
    const entry = byKey[key];
    if (!entry || entry.offlineInterruptedAt != null || !isStreamInterruptible(entry)) {
      continue;
    }
    const detail = extractStreamActivityDetail(entry);
    parts.push(
      `${key}:${entry.active ? "1" : "0"}:${entry.turnPhase ?? ""}:${detail.phase}:${detail.toolName ?? ""}`,
    );
  }
  return parts.join("|");
}

/**
 * Compact selector fingerprint for `useRuntimeStateStore.byRuntimeId`.
 * Includes terminal statuses with `statusChangedAt` (which does not move on
 * identical retained replays) so stale-stream convergence reacts immediately
 * without waiting for the periodic sweep.
 */
export function runtimeActivityFingerprint(
  byRuntimeId: Record<string, RuntimeStateEntry>,
): string {
  const keys = Object.keys(byRuntimeId);
  if (keys.length === 0) return "";
  keys.sort();
  const parts: string[] = [];
  for (const key of keys) {
    const entry = byRuntimeId[key];
    if (!entry) continue;
    const status = entry.info.status;
    const qCount = entry.pendingQuestionCount ?? 0;
    const isActiveStatus =
      status === AgentStatus.ACTIVE || status === AgentStatus.STARTING;
    if (isActiveStatus || qCount > 0) {
      parts.push(
        `${key}:${entry.daemonActorId}:${entry.info.runtimeId}:${status}:${qCount}`,
      );
    } else if (isTerminalAgentStatus(status)) {
      parts.push(
        `${key}:${entry.daemonActorId}:${entry.info.runtimeId}:${status}:${entry.statusChangedAt}`,
      );
    }
  }
  return parts.join("|");
}

/** Compact selector fingerprint for `useActorPresenceStore.byActorId`. */
export function actorPresenceFingerprint(
  byActorId: Record<string, { online: boolean } | undefined>,
): string {
  const keys = Object.keys(byActorId);
  if (keys.length === 0) return "";
  keys.sort();
  const parts: string[] = [];
  for (const key of keys) {
    const entry = byActorId[key];
    if (!entry) continue;
    parts.push(`${key}:${entry.online ? "1" : "0"}`);
  }
  return parts.join("|");
}
