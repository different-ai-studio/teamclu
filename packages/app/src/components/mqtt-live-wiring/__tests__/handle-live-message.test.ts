import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { handleLiveMessage } from "../handle-live-message";
import type { LiveWiringContext } from "../context";
import {
  LiveEventEnvelopeSchema,
  MessageKind,
  MessageSchema,
} from "@/lib/proto/teamclu_pb";
import {
  flushPendingSessionRevisionsForTests,
  useV2StreamingStore,
} from "@/stores/v2-streaming-store";
import { useSessionMessageStore } from "@/stores/session-message-store";
import { useSessionListStore } from "@/stores/session-list-store";

vi.mock("@/lib/cache/local-cache", () => ({
  upsertMessagesBatch: vi.fn().mockResolvedValue(undefined),
}));

const scheduleMarkActiveSessionRead = vi.hoisted(() => vi.fn());

vi.mock("@/lib/session/active-session-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session/active-session-read")>();
  return {
    ...actual,
    scheduleMarkActiveSessionRead,
  };
});

const SESSION_ID = "sess-wecom";
const ACTOR_ID = "actor-1";
const STREAM_KEY = `${SESSION_ID}::${ACTOR_ID}`;

function resetStores() {
  flushPendingSessionRevisionsForTests();
  useV2StreamingStore.setState({
    byKey: {},
    archived: [],
    persistedPlansBySession: {},
    interruptedFlushPending: {},
    revisionBySession: {},
  });
  useSessionMessageStore.setState({ messages: {} });
  useSessionListStore.setState({
    rows: [
      {
        id: SESSION_ID,
        title: "Live",
        team_id: "team-1",
        last_message_at: null,
        last_message_preview: null,
        mode: "collab",
        idea_id: null,
        has_unread: false,
        has_mention: false,
        created_at: null,
        updated_at: null,
      },
    ],
  });
  scheduleMarkActiveSessionRead.mockReset();
}

function mockCtx(overrides: Partial<LiveWiringContext> = {}): LiveWiringContext {
  const flushTurnAgentReply = vi.fn().mockReturnValue(true);
  return {
    pendingStreamRepliesRef: { current: {} },
    terminalFlushPendingRef: { current: {} },
    followUpActiveRef: { current: {} },
    clearTerminalFlushPending: vi.fn(),
    clearFollowUpActive: vi.fn(),
    flushTurnAgentReply,
    scheduleTerminalDaemonReplyTimeout: vi.fn(),
    removeInterruptedStreamPlaceholderForRealReply: vi.fn(),
    ...overrides,
  };
}

function textEvent(content: string) {
  const message = create(MessageSchema, {
    messageId: "text-1",
    sessionId: SESSION_ID,
    senderActorId: "actor-other",
    kind: MessageKind.TEXT,
    content,
  });
  return {
    envelope: create(LiveEventEnvelopeSchema, {
      eventId: "evt-text-1",
      eventType: "message.created",
      sessionId: SESSION_ID,
      actorId: "actor-other",
    }),
    message,
  };
}

function agentReplyEvent(content: string) {
  const message = create(MessageSchema, {
    messageId: "reply-1",
    sessionId: SESSION_ID,
    senderActorId: ACTOR_ID,
    kind: MessageKind.AGENT_REPLY,
    content,
    turnId: "turn-1",
  });
  return {
    envelope: create(LiveEventEnvelopeSchema, {
      eventId: "evt-1",
      eventType: "message.created",
      sessionId: SESSION_ID,
      actorId: ACTOR_ID,
    }),
    message,
  };
}

describe("handleLiveMessage parked AGENT_REPLY", () => {
  beforeEach(() => {
    resetStores();
  });

  it("parks a mid-turn AGENT_REPLY while the live stream is still active", () => {
    const store = useV2StreamingStore.getState();
    store.appendThinking(SESSION_ID, ACTOR_ID, "先想一下");
    store.appendOutput(SESSION_ID, ACTOR_ID, "还没说完");

    const ctx = mockCtx();
    handleLiveMessage(ctx, agentReplyEvent("还没说完"), SESSION_ID);

    expect(ctx.flushTurnAgentReply).not.toHaveBeenCalled();
    expect(ctx.pendingStreamRepliesRef.current[STREAM_KEY]).toHaveLength(1);
    expect(useSessionMessageStore.getState().messages[SESSION_ID] ?? []).toEqual([]);
  });

  it("flushes write_reply after Idle timeout closed the dock (stream inactive, terminalPending cleared)", () => {
    const store = useV2StreamingStore.getState();
    store.appendThinking(SESSION_ID, ACTOR_ID, "先刷新再回答");
    store.appendOutput(SESSION_ID, ACTOR_ID, "今天的情况是…");
    store.finishSessionActor(SESSION_ID, ACTOR_ID, {
      reason: "statusChange.terminal.timeout",
    });
    expect(useV2StreamingStore.getState().byKey[STREAM_KEY]?.active).toBe(false);

    const ctx = mockCtx();
    handleLiveMessage(ctx, agentReplyEvent("今天的情况是…"), SESSION_ID);

    expect(ctx.flushTurnAgentReply).toHaveBeenCalledWith(
      SESSION_ID,
      ACTOR_ID,
      "mqtt.message.created.streamInactive",
    );
    expect(ctx.pendingStreamRepliesRef.current[STREAM_KEY]).toHaveLength(1);
  });

  it("still flushes when terminal Idle is waiting for daemon write_reply", () => {
    const store = useV2StreamingStore.getState();
    store.appendThinking(SESSION_ID, ACTOR_ID, "思考");
    store.appendOutput(SESSION_ID, ACTOR_ID, "答案");

    const ctx = mockCtx({
      terminalFlushPendingRef: { current: { [STREAM_KEY]: true } },
    });
    handleLiveMessage(ctx, agentReplyEvent("答案"), SESSION_ID);

    expect(ctx.flushTurnAgentReply).toHaveBeenCalledWith(
      SESSION_ID,
      ACTOR_ID,
      "mqtt.message.created.terminalPending",
    );
  });
});

describe("handleLiveMessage mark-viewed ids", () => {
  beforeEach(() => {
    resetStores();
  });

  it("does not pin an unparked live AGENT_REPLY id", () => {
    const ctx = mockCtx();
    handleLiveMessage(ctx, agentReplyEvent("done"), SESSION_ID);
    expect(scheduleMarkActiveSessionRead).toHaveBeenCalledWith(SESSION_ID, null);
  });

  it("does not pin a live TEXT message id", () => {
    const ctx = mockCtx();
    handleLiveMessage(ctx, textEvent("hello"), SESSION_ID);
    expect(scheduleMarkActiveSessionRead).toHaveBeenCalledWith(SESSION_ID, null);
  });

  it("does not mark viewed for a parked mid-turn AGENT_REPLY", () => {
    const store = useV2StreamingStore.getState();
    store.appendThinking(SESSION_ID, ACTOR_ID, "thinking");
    store.appendOutput(SESSION_ID, ACTOR_ID, "partial");

    const ctx = mockCtx();
    handleLiveMessage(ctx, agentReplyEvent("partial"), SESSION_ID);
    expect(scheduleMarkActiveSessionRead).not.toHaveBeenCalled();
  });
});
