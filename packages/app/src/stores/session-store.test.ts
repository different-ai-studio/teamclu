import { describe, it, expect, beforeEach, vi } from "vitest";
import { create as createMessage } from "@bufbuild/protobuf";
import { MessageSchema, MessageKind } from "@/lib/proto/teamclu_pb";
import { useSessionMessageStore } from "./session-message-store";
import { useSessionSelectionStore } from "./session-selection-store";
import { useSessionStore } from "./session-store";
import { useComposerDraftStore } from "./composer-draft-store";
import { QuestionNoLongerPendingError } from "@/lib/teamclu/runtime-command";

const { mockAnswerAcpQuestion } = vi.hoisted(() => ({
  mockAnswerAcpQuestion: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/lib/teamclu/answer-question", () => ({
  answerAcpQuestion: mockAnswerAcpQuestion,
}));

beforeEach(() => {
  mockAnswerAcpQuestion.mockReset();
  mockAnswerAcpQuestion.mockResolvedValue(undefined);
  useSessionMessageStore.setState({ messages: {}, messageRefreshTrigger: 0 });
  useSessionSelectionStore.setState({ activeSessionId: null, currentSessionId: null });
  useSessionStore.setState({
    messages: {},
    currentSessionId: null,
    pendingQuestions: [],
    answeredQuestionsByToolCallId: {},
  });
});

describe("session-store", () => {
  const fakeMessage = (id: string, content = "x") =>
    createMessage(MessageSchema, {
      messageId: id, sessionId: "s1", senderActorId: "a1",
      kind: MessageKind.TEXT, content, createdAt: BigInt(1),
    });

  it("appends messages", () => {
    useSessionStore.getState().appendMessage("s1", fakeMessage("m1"));
    expect(useSessionStore.getState().messages["s1"].length).toBe(1);
  });

  it("dedupes by messageId", () => {
    useSessionStore.getState().appendMessage("s1", fakeMessage("m1"));
    useSessionStore.getState().appendMessage("s1", fakeMessage("m1"));
    expect(useSessionMessageStore.getState().messages["s1"].length).toBe(1);
  });

  it("returns currentMessages for currentSessionId", () => {
    useSessionSelectionStore.setState({ currentSessionId: "s1", activeSessionId: "s1" });
    useSessionMessageStore.setState({ messages: { s1: [fakeMessage("m1")] } });
    expect(useSessionStore.getState().currentMessages().length).toBe(1);
  });

  it("does not snapshot answered question state before answer RPC succeeds", async () => {
    mockAnswerAcpQuestion.mockRejectedValueOnce(new Error("rpc failed"));
    useSessionStore.setState({
      pendingQuestions: [
        {
          questionId: "q1",
          toolCallId: "tc1",
          messageId: "m1",
          sessionId: "s1",
          agentActorId: "a1",
          questions: [
            {
              id: "q-1",
              header: "Pick",
              question: "Which?",
              options: [{ label: "A", value: "a" }],
            },
          ],
        },
      ],
    });

    await expect(
      useSessionStore.getState().answerQuestion({ "q-1": "A" }, "q1"),
    ).rejects.toThrow("rpc failed");

    expect(useSessionStore.getState().answeredQuestionsByToolCallId).toEqual({});
    expect(useSessionStore.getState().pendingQuestions).toHaveLength(1);
  });

  it("snapshots answered question state after answer RPC succeeds", async () => {
    useSessionStore.setState({
      pendingQuestions: [
        {
          questionId: "q1",
          toolCallId: "tc1",
          messageId: "m1",
          sessionId: "s1",
          agentActorId: "a1",
          questions: [
            {
              id: "q-1",
              header: "Pick",
              question: "Which?",
              options: [{ label: "A", value: "a" }],
            },
          ],
        },
      ],
    });

    await useSessionStore.getState().answerQuestion({ "q-1": "A" }, "q1");

    expect(mockAnswerAcpQuestion).toHaveBeenCalledOnce();
    expect(useSessionStore.getState().answeredQuestionsByToolCallId.tc1).toEqual({
      questions: [
        {
          id: "q-1",
          header: "Pick",
          question: "Which?",
          options: [{ label: "A", value: "a" }],
        },
      ],
      answers: { "q-1": "A" },
    });
    expect(useSessionStore.getState().pendingQuestions).toHaveLength(0);
  });

  it("sends every selected label for a multi-select question", async () => {
    useSessionStore.setState({
      pendingQuestions: [
        {
          questionId: "q1",
          toolCallId: "tc1",
          messageId: "m1",
          sessionId: "s1",
          agentActorId: "a1",
          questions: [
            {
              id: "q-1",
              header: "Pick",
              question: "Which?",
              multiple: true,
              options: [
                { label: "A", value: "A" },
                { label: "C", value: "C" },
              ],
            },
          ],
        },
      ],
    });

    await useSessionStore.getState().answerQuestion({ "q-1": ["A", "C"] }, "q1");

    expect(mockAnswerAcpQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ answers: [["A", "C"]] }),
    );
    expect(useSessionStore.getState().answeredQuestionsByToolCallId.tc1?.answers).toEqual({
      "q-1": "A, C",
    });
  });

  it("keeps a peer settlement that landed while this client's answer was in flight", async () => {
    useSessionStore.setState({
      pendingQuestions: [
        {
          questionId: "q1",
          toolCallId: "tc1",
          messageId: "m1",
          sessionId: "s1",
          agentActorId: "a1",
          questions: [
            {
              id: "q-1",
              header: "Pick",
              question: "Which?",
              options: [{ label: "A", value: "a" }],
            },
          ],
        },
      ],
    });
    mockAnswerAcpQuestion.mockImplementation(async () => {
      useSessionStore.getState().settleQuestionFromPeer({
        questionId: "q1",
        toolCallId: "tc1",
        answers: [["B"]],
        answeredBy: "member-2",
        rejected: false,
      });
    });

    await useSessionStore.getState().answerQuestion({ "q-1": "A" }, "q1");

    expect(useSessionStore.getState().answeredQuestionsByToolCallId.tc1).toMatchObject({
      answers: { "q-1": "B", "0": "B" },
      answeredBy: "member-2",
    });
    expect(useSessionStore.getState().pendingQuestions).toHaveLength(0);
  });

  describe("when the daemon no longer holds the attachment", () => {
    const seedQuestion = () =>
      useSessionStore.setState({
        pendingQuestions: [
          {
            questionId: "q1",
            toolCallId: "tc1",
            messageId: "m1",
            sessionId: "s-cold",
            agentActorId: "a1",
            questions: [
              {
                id: "q-1",
                header: "部署环境",
                question: "Which?",
                options: [{ label: "staging", value: "staging" }],
              },
            ],
          },
        ],
      });
    const coldError = () =>
      new Error("daemon a1 reported no live attachment for session s-cold");

    beforeEach(() => {
      useComposerDraftStore.getState().clear("s-cold");
    });

    it("drops the question and keeps the answer in the composer", async () => {
      seedQuestion();
      mockAnswerAcpQuestion.mockRejectedValueOnce(coldError());

      const result = useSessionStore.getState().answerQuestion({ "q-1": "staging" }, "q1");
      await expect(result).rejects.toBeInstanceOf(QuestionNoLongerPendingError);

      expect(useSessionStore.getState().pendingQuestions).toHaveLength(0);
      expect(useSessionStore.getState().answeredQuestionsByToolCallId).toEqual({});
      expect(useComposerDraftStore.getState().text("s-cold")).toBe("部署环境：staging");
    });

    it("appends to a draft the user already started", async () => {
      seedQuestion();
      useComposerDraftStore.getState().setText("s-cold", "先说一句");
      mockAnswerAcpQuestion.mockRejectedValueOnce(coldError());

      await expect(
        useSessionStore.getState().answerQuestion({ "q-1": "staging" }, "q1"),
      ).rejects.toBeInstanceOf(QuestionNoLongerPendingError);

      expect(useComposerDraftStore.getState().text("s-cold")).toBe("先说一句\n部署环境：staging");
    });

    it("treats skipping a cold question as done", async () => {
      seedQuestion();
      mockAnswerAcpQuestion.mockRejectedValueOnce(coldError());

      await expect(useSessionStore.getState().skipQuestion("q1")).resolves.toBeUndefined();

      expect(useSessionStore.getState().pendingQuestions).toHaveLength(0);
      expect(useComposerDraftStore.getState().text("s-cold")).toBe("");
    });
  });
});
