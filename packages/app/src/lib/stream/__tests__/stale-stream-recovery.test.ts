import { describe, expect, it } from "vitest";
import { AgentStatus } from "@/lib/proto/amux_pb";
import {
  AGENT_OFFLINE_INTERRUPT_GRACE_MS,
  findStaleLiveStreams,
  isAgentOfflineForTurn,
  STREAM_SILENCE_RECOVERY_MS,
} from "@/lib/stream/stale-stream-recovery";
import {
  attachmentKey,
  type RuntimeStateEntry,
} from "@/stores/runtime-state-store";
import type { AgentStreamEntry } from "@/stores/v2-streaming-store";

const NOW = 1_800_000_000_000;
const AGENT = "b2d7df56-6cc8-4646-9352-f0f119a44f11";

const stream = (
  overrides: Partial<AgentStreamEntry> = {},
): AgentStreamEntry => ({
  sessionId: "s1",
  actorId: AGENT,
  outputText: "hello",
  thinkingText: "",
  parts: [],
  toolCalls: [],
  planEntries: [],
  pendingPermissionsByRequestId: {},
  errorMessage: null,
  errorDetails: null,
  active: true,
  lastUpdate: NOW - 1_000,
  streamId: `s1::${AGENT}::1`,
  ...overrides,
});

const runtime = (
  status: AgentStatus,
  statusChangedAt: number,
  sessionId = "s1",
  lastUpdated = statusChangedAt,
): Record<string, RuntimeStateEntry> => ({
  [attachmentKey(AGENT, sessionId)]: {
    daemonActorId: AGENT,
    lastUpdated,
    statusChangedAt,
    info: {
      runtimeId: sessionId,
      agentType: 0,
      status,
      availableModels: [],
      currentModel: "",
    } as RuntimeStateEntry["info"],
  },
});

const find = (
  byKey: Record<string, AgentStreamEntry>,
  byRuntimeId: Record<string, RuntimeStateEntry> = {},
) => findStaleLiveStreams({ byKey, byRuntimeId, now: NOW });

describe("findStaleLiveStreams — runtime retain reconciliation", () => {
  it("flags a live dock whose runtime retain went terminal after the last event", () => {
    expect(
      find({ k: stream() }, runtime(AgentStatus.IDLE, NOW - 500)),
    ).toEqual([{ sessionId: "s1", actorId: AGENT, reason: "runtime-terminal" }]);
  });

  it("ignores a terminal retain older than the last stream event", () => {
    // Previous turn's retain re-flushed on reconnect while a new turn streams.
    expect(find({ k: stream() }, runtime(AgentStatus.IDLE, NOW - 5_000))).toEqual(
      [],
    );
  });

  it("ignores an unchanged Idle re-delivered after the next turn opened", () => {
    // Idle since the previous turn ended; the same snapshot arrives again
    // just after the new turn's placeholder.
    expect(
      find(
        { k: stream({ lastUpdate: NOW - 1_000 }) },
        runtime(AgentStatus.IDLE, NOW - 30_000, "s1", NOW - 500),
      ),
    ).toEqual([]);
  });

  it("recovers even with a tool call still marked in flight", () => {
    const entry = stream({
      toolCalls: [{ id: "t1", status: "calling" }] as never,
    });
    expect(
      find({ k: entry }, runtime(AgentStatus.IDLE, NOW - 500)),
    ).toHaveLength(1);
  });

  it("leaves an inactive stream alone", () => {
    expect(
      find({ k: stream({ active: false }) }, runtime(AgentStatus.IDLE, NOW)),
    ).toEqual([]);
  });

  it("ignores a newer terminal retain from another session", () => {
    expect(
      find(
        { k: stream() },
        {
          ...runtime(AgentStatus.ACTIVE, NOW - 500, "s1"),
          ...runtime(AgentStatus.IDLE, NOW - 100, "s2"),
        },
      ),
    ).toEqual([]);
  });

  it("uses the current session terminal retain when another session is newer", () => {
    expect(
      find(
        { k: stream() },
        {
          ...runtime(AgentStatus.IDLE, NOW - 500, "s1"),
          ...runtime(AgentStatus.ACTIVE, NOW - 100, "s2"),
        },
      ),
    ).toEqual([
      { sessionId: "s1", actorId: AGENT, reason: "runtime-terminal" },
    ]);
  });
});

describe("findStaleLiveStreams — silence fallback", () => {
  const silent = () =>
    stream({ lastUpdate: NOW - STREAM_SILENCE_RECOVERY_MS - 1 });

  it("flags a stream silent past the threshold with no retain available", () => {
    expect(find({ k: silent() })).toEqual([
      { sessionId: "s1", actorId: AGENT, reason: "silent" },
    ]);
  });

  it("keeps waiting while the runtime still reports ACTIVE", () => {
    expect(find({ k: silent() }, runtime(AgentStatus.ACTIVE, NOW))).toEqual([]);
  });

  it("keeps waiting while a tool call is in flight", () => {
    for (const status of ["calling", "waiting"]) {
      const entry = stream({
        lastUpdate: NOW - STREAM_SILENCE_RECOVERY_MS - 1,
        toolCalls: [{ id: "t1", status }] as never,
      });
      expect(find({ k: entry })).toEqual([]);
    }
  });

  it("does not flag a stream that is merely quiet", () => {
    expect(
      find({ k: stream({ lastUpdate: NOW - STREAM_SILENCE_RECOVERY_MS + 1 }) }),
    ).toEqual([]);
  });
});

describe("findStaleLiveStreams — agent device offline mid-turn", () => {
  const offlineFor = (ms: number) => () => ({
    presence: "offline" as const,
    offlineSince: NOW - ms,
  });
  const findWith = (
    entry: AgentStreamEntry,
    presenceOf: Parameters<typeof findStaleLiveStreams>[0]["presenceOf"],
    byRuntimeId: Record<string, RuntimeStateEntry> = {},
  ) =>
    findStaleLiveStreams({
      byKey: { [`s1::${AGENT}`]: entry },
      byRuntimeId,
      now: NOW,
      presenceOf,
    });

  it("reports a streaming turn whose device is offline past the grace, even with ACTIVE retain and a tool in flight", () => {
    const entry = stream({
      lastUpdate: NOW - AGENT_OFFLINE_INTERRUPT_GRACE_MS - 1,
      turnPhase: "streaming",
      toolCalls: [{ id: "t1", name: "bash", status: "calling" } as AgentStreamEntry["toolCalls"][number]],
    });
    const stale = findWith(
      entry,
      offlineFor(AGENT_OFFLINE_INTERRUPT_GRACE_MS + 1),
      runtime(AgentStatus.ACTIVE, NOW - 60_000),
    );
    expect(stale).toEqual([{ sessionId: "s1", actorId: AGENT, reason: "agent-offline" }]);
  });

  it("waits out the grace window so a brief reconnect does not interrupt", () => {
    const entry = stream({ lastUpdate: NOW - 60_000, turnPhase: "streaming" });
    expect(findWith(entry, offlineFor(5_000))).toEqual([]);
  });

  it("ignores a stale offline retain while deltas keep arriving", () => {
    const entry = stream({ lastUpdate: NOW - 1_000, turnPhase: "streaming" });
    expect(findWith(entry, offlineFor(10 * 60_000))).toEqual([]);
  });

  it("never interrupts on unknown or online presence", () => {
    const entry = stream({ lastUpdate: NOW - 10 * 60_000, turnPhase: "streaming" });
    expect(
      findWith(entry, () => ({ presence: "unknown", offlineSince: null })).map((s) => s.reason),
    ).not.toContain("agent-offline");
    expect(
      findWith(entry, () => ({ presence: "online", offlineSince: null })).map((s) => s.reason),
    ).not.toContain("agent-offline");
  });

  it("covers an open dock that statusChange already marked inactive", () => {
    const entry = stream({
      active: false,
      turnPhase: "streaming",
      lastUpdate: NOW - 60_000,
    });
    expect(findWith(entry, offlineFor(60_000))).toEqual([
      { sessionId: "s1", actorId: AGENT, reason: "agent-offline" },
    ]);
  });

  it("skips closed turns", () => {
    const entry = stream({ active: false, turnPhase: "closed", lastUpdate: NOW - 60_000 });
    expect(findWith(entry, offlineFor(60_000))).toEqual([]);
  });
});

describe("isAgentOfflineForTurn", () => {
  it("needs both the offline retain and the last event older than the grace", () => {
    const base = { presence: "offline" as const, now: NOW, graceMs: 20_000 };
    expect(isAgentOfflineForTurn({ ...base, offlineSince: NOW - 20_000, lastStreamUpdate: NOW - 20_000 })).toBe(true);
    expect(isAgentOfflineForTurn({ ...base, offlineSince: NOW - 19_999, lastStreamUpdate: NOW - 60_000 })).toBe(false);
    expect(isAgentOfflineForTurn({ ...base, offlineSince: NOW - 60_000, lastStreamUpdate: NOW - 19_999 })).toBe(false);
    expect(isAgentOfflineForTurn({ ...base, offlineSince: null, lastStreamUpdate: NOW - 60_000 })).toBe(false);
  });
});
