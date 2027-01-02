import { AgentStatus } from "@/lib/proto/amux_pb";
import {
  classifySessionListKind,
  type SessionListKind,
} from "@/lib/session/session-list-kind";
import {
  findStaleLiveStreams,
  type AgentPresenceProbe,
} from "@/lib/stream/stale-stream-recovery";
import type { RuntimeStateEntry } from "@/stores/runtime-state-store";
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
  waiting: number;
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

export function formatActivityToolName(
  call: Pick<ToolCall, "name" | "toolKind">,
): string {
  let raw = (call.name || "").trim();
  if (raw.startsWith("mcp__")) {
    const parts = raw.split("__").filter(Boolean);
    if (parts.length >= 3) {
      raw = parts.slice(2).join("__");
    }
  } else if (raw.includes("/")) {
    const tail = raw.split("/").pop()?.trim();
    if (tail) raw = tail;
  }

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
    const nameLower = (call.name || "").trim().toLowerCase();
    if (nameLower === "question") continue;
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
  if (entry.outputText.trim().length > 0 || entry.turnPhase === "awaiting_reply") {
    return { phase: "responding" };
  }
  return { phase: "thinking" };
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

export function resolveSessionActivityOwner(
  sessionId: string | undefined | null,
  sessions: Pick<Session, "id" | "parentID">[],
  fallbackSessionId?: string | null,
): string | null {
  const startingId = sessionId || fallbackSessionId || null;
  if (!startingId) return null;

  const byId = new Map(sessions.map((session) => [session.id, session]));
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

function makePresenceProbe(
  actorPresenceById: ActorPresenceMap,
): AgentPresenceProbe {
  return (actorId: string) => {
    const entry = actorPresenceById[actorId];
    if (!entry) return { presence: "unknown", offlineSince: null };
    return entry.online
      ? { presence: "online", offlineSince: null }
      : { presence: "offline", offlineSince: entry.lastUpdated };
  };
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

  const mark = (
    sessionId: string | undefined | null,
    activity: SessionListActivity,
  ) => {
    const owner = resolveSessionActivityOwner(
      sessionId,
      sessions,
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
  const hasStreams = Object.keys(streamingByKey).length > 0;
  const staleKeys = hasStreams
    ? new Set(
        findStaleLiveStreams({
          byKey: streamingByKey,
          byRuntimeId: runtimeById,
          now,
          presenceOf: makePresenceProbe(actorPresenceById),
        }).map((s) => `${s.sessionId}::${s.actorId}`),
      )
    : null;

  for (const [key, entry] of Object.entries(streamingByKey)) {
    if (entry.offlineInterruptedAt != null) continue;
    if (!isStreamInterruptible(entry)) continue;
    if (staleKeys?.has(key)) continue;
    const presence = actorPresenceById[entry.actorId];
    if (presence && !presence.online) continue;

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
    regular: { running: 0, waiting: 0 },
    channel: { running: 0, waiting: 0 },
    app: { running: 0, waiting: 0 },
    cron: { running: 0, waiting: 0 },
  };
}

/** Aggregate live running/waiting counts per session-list kind bucket. */
export function aggregateActivityByKind(
  rows: readonly { id: string; source?: string | null; app_id?: string | null }[],
  activityMap: ReadonlyMap<string, SessionListActivity>,
): ActivityByKind {
  const out = emptyActivityByKind();
  if (activityMap.size === 0) return out;
  for (const row of rows) {
    const activity = activityMap.get(row.id);
    if (!activity) continue;
    const kind = classifySessionListKind(row);
    if (!kind) continue;
    if (activity.state === "waiting") out[kind].waiting += 1;
    else out[kind].running += 1;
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
      `${key}:${entry.turnPhase ?? (entry.active ? "a" : "i")}:${detail.phase}:${detail.toolName ?? ""}`,
    );
  }
  return parts.join("|");
}

/** Compact selector fingerprint for `useRuntimeStateStore.byRuntimeId`. */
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
    // Include statusChangedAt only on terminal statuses? No: keeping status +
    // pendingQuestionCount covers transitions while ignoring re-delivered
    // identical retains.
    if (!isActiveStatus && qCount === 0) continue;
    parts.push(
      `${key}:${entry.daemonActorId}:${entry.info.runtimeId}:${status}:${qCount}`,
    );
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
