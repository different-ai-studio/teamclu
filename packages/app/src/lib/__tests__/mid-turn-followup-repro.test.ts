/**
 * Repro tests for the mid-turn follow-up bug: a second user message while
 * opencode is still processing can drop the Composer live panel and skip
 * late toolUse events.
 *
 * The live-daemon half used `POST /v1/session-live/ingest` (retired with the
 * outbound local fast path). Keep the client-store simulation below; inject
 * mid-turn follow-ups via Cloud send / MQTT when re-running against a daemon.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { create } from "@bufbuild/protobuf";
import { MessageSchema, MessageKind } from "@/lib/proto/teamclu_pb";
import {
  clearFlushedTurn,
  registerFlushedTurn,
  resetFlushedTurnRegistryForTests,
} from "@/lib/stream/flushed-turn-registry";
import { shouldPatchFlushedToolEvent } from "@/lib/stream/live-agent-stream";
import {
  isStreamInterruptible,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";
import { useSessionMessageStore } from "@/stores/session-message-store";

function resetStreamingStore() {
  useV2StreamingStore.setState({
    byKey: {},
    archived: [],
    revisionBySession: {},
    interruptedFlushPending: {},
    persistedPlansBySession: {},
  });
}

describe("mid-turn follow-up repro (client store simulation)", () => {
  beforeEach(() => {
    resetFlushedTurnRegistryForTests();
    resetStreamingStore();
  });

  it("terminal flush with inactive live stream gates late toolUse (matches mqtt.toolUse.skipAfterFlush)", () => {
    const sessionId = "s1";
    const actorId = "agent-1";
    const store = useV2StreamingStore.getState();

    store.beginPlanningPlaceholder(sessionId, actorId);
    store.appendOutput(sessionId, actorId, "Turn 1 output");
    store.pushToolUse(sessionId, actorId, {
      toolId: "tool-1",
      toolName: "grep",
      description: "search",
      params: {},
      toolKind: "search",
    });

    const beforeFlush = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(isStreamInterruptible(beforeFlush)).toBe(true);
    expect(beforeFlush.toolCalls).toHaveLength(1);

    registerFlushedTurn(sessionId, actorId, {
      messageId: "msg-flushed",
      streamId: beforeFlush.streamId,
      turnId: "turn-1",
    });
    store.finishSessionActor(sessionId, actorId);

    const liveEntry = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(liveEntry?.active ?? false).toBe(false);

    const wouldSkipLateToolUse = shouldPatchFlushedToolEvent(
      sessionId,
      actorId,
      "tool-late",
      liveEntry,
    );
    expect(wouldSkipLateToolUse).toBe(true);
  });

  it("second ACTIVE after flush clears registry but beginPlanning skips when turn1 still has content", () => {
    const sessionId = "s1";
    const actorId = "agent-1";
    const store = useV2StreamingStore.getState();

    store.beginPlanningPlaceholder(sessionId, actorId);
    store.appendOutput(sessionId, actorId, "In-flight text");

    clearFlushedTurn(sessionId, actorId);
    store.beginPlanningPlaceholder(sessionId, actorId);

    const entry = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(entry.outputText).toBe("In-flight text");
    expect(isStreamInterruptible(entry)).toBe(true);
  });

  it("race: terminal flush after second ACTIVE hides live panel and drops late toolUse", async () => {
    const sessionId = "s1";
    const actorId = "agent-1";
    const store = useV2StreamingStore.getState();

    store.beginPlanningPlaceholder(sessionId, actorId);
    store.appendOutput(sessionId, actorId, "Step 1");
    store.pushToolUse(sessionId, actorId, {
      toolId: "tool-1",
      toolName: "grep",
      description: "search",
      params: {},
      toolKind: "search",
    });

    const turn1 = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];

    clearFlushedTurn(sessionId, actorId);
    store.beginPlanningPlaceholder(sessionId, actorId);

    const reply = create(MessageSchema, {
      messageId: "msg-flushed",
      sessionId,
      senderActorId: actorId,
      kind: MessageKind.AGENT_REPLY,
      content: "Step 1",
      turnId: "turn-1",
      createdAt: BigInt(100),
    });
    Object.assign(reply, {
      partsJson: JSON.stringify([
        { id: "p1", type: "text", text: "Step 1", content: "Step 1" },
      ]),
    });
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore(sessionId, reply);
    registerFlushedTurn(sessionId, actorId, {
      messageId: "msg-flushed",
      streamId: turn1.streamId,
      turnId: "turn-1",
    });
    store.finishSessionActor(sessionId, actorId);

    const liveAfter = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(liveAfter?.active ?? false).toBe(false);

    const { patchPersistedToolUse } = await import("@/lib/stream/streaming-persist");
    const patched = await patchPersistedToolUse({
      sessionId,
      actorId,
      toolId: "tool-late",
      toolName: "grep",
      description: "late search",
      params: { pattern: "foo" },
      toolKind: "search",
    });
    expect(patched).toBe(true);

    const stored = useSessionMessageStore.getState().messages[sessionId]?.[0] as {
      partsJson?: string;
    };
    const parts = JSON.parse(stored.partsJson ?? "[]");
    expect(parts.some((p: { toolCall?: { id?: string } }) => p.toolCall?.id === "tool-late")).toBe(
      true,
    );
  });

  it("follow-up beginPlanning after flush reopens empty active dock", () => {
    const sessionId = "s1";
    const actorId = "agent-1";
    const store = useV2StreamingStore.getState();

    store.beginPlanningPlaceholder(sessionId, actorId);
    store.appendOutput(sessionId, actorId, "Turn 1 still running");
    store.beginPlanningPlaceholder(sessionId, actorId);

    const midTurn = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(midTurn.outputText).toBe("Turn 1 still running");

    store.finishSessionActor(sessionId, actorId);
    store.beginPlanningPlaceholder(sessionId, actorId);

    const entry = useV2StreamingStore.getState().byKey[`${sessionId}::${actorId}`];
    expect(entry?.active).toBe(true);
    expect(entry.outputText).toBe("");
  });
});
