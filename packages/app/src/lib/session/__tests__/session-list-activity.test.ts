import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { AgentStatus, RuntimeInfoSchema } from "@/lib/proto/amux_pb";
import type { RuntimeStateEntry } from "@/stores/runtime-state-store";
import type { AgentStreamEntry } from "@/stores/v2-streaming-store";
import {
  aggregateActivityByKind,
  buildSessionListActivityMap,
  formatActivityToolName,
  resolveSessionActivityOwner,
  runtimeActivityFingerprint,
  streamingActivityFingerprint,
} from "@/lib/session/session-list-activity";

function mkRuntime(
  daemonActorId: string,
  sessionId: string,
  status: AgentStatus,
  over: Partial<RuntimeStateEntry> = {},
): RuntimeStateEntry {
  return {
    daemonActorId,
    info: create(RuntimeInfoSchema, { runtimeId: sessionId, status }),
    lastUpdated: 10_000,
    statusChangedAt: 10_000,
    pendingQuestionCount: 0,
    ...over,
  };
}

function mkStream(
  sessionId: string,
  actorId: string,
  over: Partial<AgentStreamEntry> = {},
): AgentStreamEntry {
  return {
    sessionId,
    actorId,
    outputText: "",
    thinkingText: "",
    parts: [],
    toolCalls: [],
    planEntries: [],
    errorMessage: null,
    errorDetails: null,
    lastUpdate: 10_000,
    active: true,
    turnPhase: "streaming",
    streamId: "stream-1",
    ...over,
  };
}

describe("session-list-activity", () => {
  const sessions = [
    { id: "parent-1", title: "Parent", messages: [], updatedAt: new Date(), createdAt: new Date() },
    { id: "child-1", title: "Child", parentID: "parent-1", messages: [], updatedAt: new Date(), createdAt: new Date() },
    { id: "standalone", title: "Standalone", messages: [], updatedAt: new Date(), createdAt: new Date() },
  ];

  it("attributes child session activity to the parent session", () => {
    expect(resolveSessionActivityOwner("child-1", sessions, "child-1")).toBe("parent-1");
  });

  it("returns no entries for static sessions", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "standalone",
      sessionStatuses: {},
      pendingQuestionIdsBySession: {},
      pendingQuestions: [],
      streamingMessageId: null,
      streamingChildSessionIds: [],
    });

    expect(map.size).toBe(0);
  });

  it("shows question activity on the parent when the child is waiting", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "parent-1",
      sessionStatuses: {},
      pendingQuestionIdsBySession: { "child-1": ["tc-1"] },
      pendingQuestions: [
        {
          questionId: "q-event",
          toolCallId: "tc-1",
          messageId: "msg-1",
          sessionId: "child-1",
          questions: [{ question: "Continue?", options: [] }],
        },
      ],
      streamingMessageId: null,
      streamingChildSessionIds: [],
    });

    expect(map.get("parent-1")).toEqual(
      expect.objectContaining({
        state: "waiting",
        kind: "question",
        count: 1,
      }),
    );
  });

  it("lets a waiting question win over a running turn", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "standalone",
      sessionStatuses: { "parent-1": { type: "busy" } },
      pendingQuestionIdsBySession: { "child-1": ["tc-1"] },
      pendingQuestions: [],
      streamingMessageId: null,
      streamingChildSessionIds: [],
    });

    expect(map.get("parent-1")).toEqual(
      expect.objectContaining({ state: "waiting", kind: "question" }),
    );
  });

  it("reads global daemon ACTIVE / STARTING / pendingQuestionCount from runtimeById", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: null,
      runtimeById: {
        "agent-1::bg-active": mkRuntime("agent-1", "bg-active", AgentStatus.ACTIVE),
        "agent-2::bg-starting": mkRuntime("agent-2", "bg-starting", AgentStatus.STARTING),
        "agent-1::bg-idle": mkRuntime("agent-1", "bg-idle", AgentStatus.IDLE),
        "agent-2::bg-question": mkRuntime("agent-2", "bg-question", AgentStatus.ACTIVE, {
          pendingQuestionCount: 2,
        }),
      },
      actorPresenceById: {
        "agent-1": { online: true, lastUpdated: 10_000 },
        "agent-2": { online: true, lastUpdated: 10_000 },
      },
      now: 10_500,
    });

    expect(map.get("bg-active")).toEqual({
      state: "running",
      kind: "streaming",
      phase: "working",
      actorIds: ["agent-1"],
    });
    expect(map.get("bg-starting")).toEqual({
      state: "running",
      kind: "streaming",
      phase: "starting",
      actorIds: ["agent-2"],
    });
    expect(map.get("bg-idle")).toBeUndefined();
    expect(map.get("bg-question")).toEqual({
      state: "waiting",
      kind: "question",
      count: 2,
      actorIds: ["agent-2"],
    });
  });

  it("suppresses stale ACTIVE runtime and live stream entries when the daemon is offline", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-off",
      runtimeById: {
        "agent-off::s-off": mkRuntime("agent-off", "s-off", AgentStatus.ACTIVE),
      },
      streamingByKey: {
        "s-off::agent-off": mkStream("s-off", "agent-off", { outputText: "halfway" }),
      },
      actorPresenceById: {
        "agent-off": { online: false, lastUpdated: 9_000 },
      },
      now: 10_500,
    });

    expect(map.get("s-off")).toBeUndefined();
  });

  it("extracts tool, responding, and thinking phases from streamingByKey and merges actorIds", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-tool",
      runtimeById: {
        "agent-a::s-tool": mkRuntime("agent-a", "s-tool", AgentStatus.ACTIVE),
        "agent-b::s-tool": mkRuntime("agent-b", "s-tool", AgentStatus.ACTIVE),
      },
      streamingByKey: {
        "s-tool::agent-a": mkStream("s-tool", "agent-a", {
          toolCalls: [
            {
              id: "tc-1",
              name: "mcp__teamclu-introspect__memory_search",
              status: "calling",
              arguments: {},
            },
          ],
        }),
        "s-reply::agent-a": mkStream("s-reply", "agent-a", {
          outputText: "Here is the result",
        }),
        "s-think::agent-a": mkStream("s-think", "agent-a", {
          thinkingText: "Planning...",
        }),
        "s-interrupted::agent-a": mkStream("s-interrupted", "agent-a", {
          offlineInterruptedAt: 9_500,
        }),
      },
      now: 10_500,
    });

    expect(map.get("s-tool")).toEqual({
      state: "running",
      kind: "streaming",
      phase: "tool",
      toolName: "memory_search",
      actorIds: ["agent-a", "agent-b"],
    });
    expect(map.get("s-reply")?.phase).toBe("responding");
    expect(map.get("s-think")?.phase).toBe("thinking");
    expect(map.get("s-interrupted")).toBeUndefined();
  });

  it("drops streams that went silent past the stale recovery threshold", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-stale",
      streamingByKey: {
        "s-stale::agent-a": mkStream("s-stale", "agent-a", { lastUpdate: 1_000 }),
      },
      now: 200_000,
    });

    expect(map.get("s-stale")).toBeUndefined();
  });

  it("formats built-in and MCP tool names cleanly", () => {
    expect(formatActivityToolName({ name: "bash" })).toBe("Bash");
    expect(formatActivityToolName({ name: "read_file" })).toBe("Read");
    expect(formatActivityToolName({ name: "mcp__github__list_prs" })).toBe("list_prs");
    expect(formatActivityToolName({ name: "teamclu/memory_propose" })).toBe("memory_propose");
    expect(formatActivityToolName({ name: "other", toolKind: "execute" })).toBe("Bash");
  });

  it("keeps streamingActivityFingerprint stable across incremental output text deltas", () => {
    const first = streamingActivityFingerprint({
      "s-1::a-1": mkStream("s-1", "a-1", { outputText: "Hello", lastUpdate: 100 }),
    });
    const second = streamingActivityFingerprint({
      "s-1::a-1": mkStream("s-1", "a-1", { outputText: "Hello world, more tokens...", lastUpdate: 250 }),
    });
    expect(first).toBe(second);

    const withTool = streamingActivityFingerprint({
      "s-1::a-1": mkStream("s-1", "a-1", {
        outputText: "Hello world",
        toolCalls: [{ id: "tc-1", name: "bash", status: "calling", arguments: {} }],
      }),
    });
    expect(withTool).not.toBe(second);
  });

  it("drops finalized (active: false) streams when runtime turns terminal or goes silent", () => {
    const finalizedTerminal = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-fin",
      runtimeById: {
        "agent-a::s-fin": mkRuntime("agent-a", "s-fin", AgentStatus.IDLE, {
          statusChangedAt: 12_000,
        }),
      },
      streamingByKey: {
        "s-fin::agent-a": mkStream("s-fin", "agent-a", {
          active: false,
          turnPhase: "streaming",
          outputText: "Done",
          lastUpdate: 10_000,
        }),
      },
      now: 12_500,
    });
    expect(finalizedTerminal.get("s-fin")).toBeUndefined();

    const finalizedSilent = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-fin-silent",
      streamingByKey: {
        "s-fin-silent::agent-a": mkStream("s-fin-silent", "agent-a", {
          active: false,
          turnPhase: "streaming",
          outputText: "Done",
          lastUpdate: 1_000,
        }),
      },
      now: 200_000,
    });
    expect(finalizedSilent.get("s-fin-silent")).toBeUndefined();
  });

  it("ignores MCP-prefixed question tool calls when extracting active tool phase", () => {
    const map = buildSessionListActivityMap({
      sessions,
      activeSessionId: "s-qtool",
      streamingByKey: {
        "s-qtool::agent-a": mkStream("s-qtool", "agent-a", {
          toolCalls: [
            {
              id: "tc-q",
              name: "mcp__teamclu__question",
              status: "calling",
              arguments: {},
            },
          ],
        }),
      },
      now: 10_500,
    });

    expect(map.get("s-qtool")?.phase).toBe("thinking");
    expect(map.get("s-qtool")?.toolName).toBeUndefined();
  });

  it("includes terminal runtime statuses in runtimeActivityFingerprint without moving on identical replays", () => {
    const idle1 = runtimeActivityFingerprint({
      "agent-a::s-1": mkRuntime("agent-a", "s-1", AgentStatus.IDLE, {
        lastUpdated: 10_000,
        statusChangedAt: 10_000,
      }),
    });
    const idleReplay = runtimeActivityFingerprint({
      "agent-a::s-1": mkRuntime("agent-a", "s-1", AgentStatus.IDLE, {
        lastUpdated: 50_000,
        statusChangedAt: 10_000,
      }),
    });
    const errorNext = runtimeActivityFingerprint({
      "agent-a::s-1": mkRuntime("agent-a", "s-1", AgentStatus.ERROR, {
        lastUpdated: 60_000,
        statusChangedAt: 60_000,
      }),
    });

    expect(idle1).not.toBe("");
    expect(idle1).toBe(idleReplay);
    expect(errorNext).not.toBe(idle1);
  });

  it("aggregates active counts per session list kind including unvisited kinds via sessionKindById", () => {
    const activityMap = new Map([
      ["s-reg", { state: "running" as const, kind: "streaming" as const }],
      ["s-cron-unvisited", { state: "running" as const, kind: "streaming" as const }],
      ["s-app-unvisited", { state: "waiting" as const, kind: "question" as const }],
      ["s-ch-retry", { state: "waiting" as const, kind: "retry" as const }],
    ]);
    const counts = aggregateActivityByKind(
      // Only regular rows are loaded in `rows`; foreign kinds live in sessionKindById / attention.
      [{ id: "s-reg", source: "user", app_id: null }],
      activityMap,
      {
        sessionKindById: {
          "s-cron-unvisited": "cron",
          "s-app-unvisited": "app",
        },
        attentionBySessionId: {
          "s-ch-retry": { kind: "channel" },
        },
      },
    );

    expect(counts).toEqual({
      regular: { running: 1, question: 0, retry: 0 },
      channel: { running: 0, question: 0, retry: 1 },
      app: { running: 0, question: 1, retry: 0 },
      cron: { running: 1, question: 0, retry: 0 },
    });
  });
});
