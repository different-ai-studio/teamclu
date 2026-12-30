import { beforeEach, describe, expect, it } from "vitest";
import { create as createMessage } from "@bufbuild/protobuf";
import { MessageKind, MessageSchema } from "@/lib/proto/teamclu_pb";
import {
  clearFeedbackNudge,
  peekFeedbackNudge,
} from "@/lib/messages/feedback-nudge";
import { useSessionSelectionStore } from "./session-selection-store";
import { useSessionMessageStore } from "./session-message-store";

beforeEach(() => {
  useSessionSelectionStore.setState({
    activeSessionId: null,
    currentSessionId: null,
    viewingArchivedSessionId: null,
  });
  useSessionMessageStore.setState({
    messages: {},
    messageRefreshTrigger: 0,
    messageRefreshForceFull: false,
  });
  clearFeedbackNudge();
});

describe("session-message-store", () => {
  const fakeMessage = (id: string, content = "x") =>
    createMessage(MessageSchema, {
      messageId: id,
      sessionId: "s1",
      senderActorId: "a1",
      kind: MessageKind.TEXT,
      content,
      createdAt: BigInt(1),
    });

  it("appends messages by session", () => {
    useSessionMessageStore.getState().appendMessage("s1", fakeMessage("m1"));

    expect(useSessionMessageStore.getState().messages.s1).toHaveLength(1);
  });

  it("dedupes appended messages by messageId", () => {
    useSessionMessageStore.getState().appendMessage("s1", fakeMessage("m1"));
    useSessionMessageStore.getState().appendMessage("s1", fakeMessage("m1"));

    expect(useSessionMessageStore.getState().messages.s1).toHaveLength(1);
  });

  it("replaces an existing message in place by messageId without changing order", () => {
    useSessionMessageStore.getState().appendMessage("s1", fakeMessage("m1", "before"));
    useSessionMessageStore.getState().appendMessage("s1", fakeMessage("m2", "second"));
    useSessionMessageStore.getState().replaceMessage("s1", fakeMessage("m1", "after"));

    const rows = useSessionMessageStore.getState().messages.s1 ?? [];
    expect(rows.map((m) => [m.messageId, m.content])).toEqual([
      ["m1", "after"],
      ["m2", "second"],
    ]);
  });

  it("returns current messages from the v2 selection store", () => {
    useSessionSelectionStore.setState({
      activeSessionId: "s1",
      currentSessionId: "s1",
    });
    useSessionMessageStore.getState().setMessages("s1", [fakeMessage("m1")]);

    expect(useSessionMessageStore.getState().currentMessages()).toHaveLength(1);
  });

  it("bumps refresh trigger for active session reloads", async () => {
    await useSessionMessageStore.getState().reloadActiveSessionMessages();

    expect(useSessionMessageStore.getState().messageRefreshTrigger).toBe(1);
  });

  it("sets force-full flag when requested", async () => {
    await useSessionMessageStore.getState().reloadActiveSessionMessages({ full: true });

    expect(useSessionMessageStore.getState().messageRefreshForceFull).toBe(true);
  });

  it("replaceTurnAgentRepliesInStore keeps one agent_reply per turn", () => {
    const first = createMessage(MessageSchema, {
      messageId: "r1",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "first",
      turnId: "turn-1",
      createdAt: BigInt(1),
    });
    const second = createMessage(MessageSchema, {
      messageId: "r2",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "second",
      turnId: "turn-1",
      createdAt: BigInt(2),
    });
    useSessionMessageStore.getState().appendMessage("s1", first);
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore("s1", second);

    const rows = useSessionMessageStore.getState().messages.s1 ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.messageId).toBe("r2");
    expect(rows[0]?.content).toBe("second");
  });

  it("replaceTurnAgentRepliesInStore merges partsJson when late row replaces enriched reply", () => {
    const parts = JSON.stringify([{ type: "text", text: "done" }]);
    const enriched = createMessage(MessageSchema, {
      messageId: "r1",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "done",
      turnId: "turn-1",
      createdAt: BigInt(1),
    });
    Object.assign(enriched, { partsJson: parts });
    const late = createMessage(MessageSchema, {
      messageId: "r2",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "done",
      turnId: "turn-1",
      metadataJson: JSON.stringify({ attachments: [{ filename: "a.txt" }] }),
      createdAt: BigInt(2),
    });
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore("s1", enriched);
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore("s1", late);

    const row = useSessionMessageStore.getState().messages.s1?.[0];
    expect(row?.messageId).toBe("r2");
    expect((row as { partsJson?: string }).partsJson).toBe(parts);
    expect(JSON.parse(row?.metadataJson ?? "{}").attachments).toHaveLength(1);
  });

  it("replaceTurnAgentRepliesInStore inserts by createdAt instead of appending", () => {
    const earlyUser = createMessage(MessageSchema, {
      messageId: "u1",
      sessionId: "s1",
      senderActorId: "user",
      kind: MessageKind.TEXT,
      content: "first",
      createdAt: BigInt(1),
    });
    const lateUser = createMessage(MessageSchema, {
      messageId: "u2",
      sessionId: "s1",
      senderActorId: "user",
      kind: MessageKind.TEXT,
      content: "second",
      createdAt: BigInt(3),
    });
    const lateReply = createMessage(MessageSchema, {
      messageId: "r-late",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "late turn",
      turnId: "turn-late",
      createdAt: BigInt(4),
    });
    const earlyReply = createMessage(MessageSchema, {
      messageId: "r-early",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "early turn",
      turnId: "turn-early",
      createdAt: BigInt(2),
    });
    useSessionMessageStore.getState().setMessages("s1", [
      earlyUser,
      lateUser,
      lateReply,
    ]);
    useSessionMessageStore
      .getState()
      .replaceTurnAgentRepliesInStore("s1", earlyReply);

    const ids =
      useSessionMessageStore.getState().messages.s1?.map((row) => row.messageId) ??
      [];
    expect(ids).toEqual(["u1", "r-early", "u2", "r-late"]);
  });

  it("arms a feedback nudge when a live AGENT_REPLY lands", () => {
    const reply = createMessage(MessageSchema, {
      messageId: "r-live",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "done",
      turnId: "turn-live",
      createdAt: BigInt(1),
    });
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore("s1", reply);
    expect(peekFeedbackNudge()).toBe("r-live");
  });

  it("clears the feedback nudge when history setMessages remounts the thread", () => {
    const reply = createMessage(MessageSchema, {
      messageId: "r-live",
      sessionId: "s1",
      senderActorId: "agent",
      kind: MessageKind.AGENT_REPLY,
      content: "done",
      turnId: "turn-live",
      createdAt: BigInt(1),
    });
    useSessionMessageStore.getState().replaceTurnAgentRepliesInStore("s1", reply);
    expect(peekFeedbackNudge()).toBe("r-live");

    useSessionMessageStore.getState().setMessages("s1", [reply]);
    expect(peekFeedbackNudge()).toBeNull();
  });
});
