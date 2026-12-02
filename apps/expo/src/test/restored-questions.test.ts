import { create, toBinary } from "@bufbuild/protobuf";
import {
  ActorPresenceSchema,
  LiveSessionSchema,
  PendingQuestionSchema,
} from "@teamclu/app/proto/amux_pb";
import { describe, expect, it } from "vitest";

import { decodeActorPresence, type ActorPresenceSnapshot } from "../features/actors/actor-presence";
import {
  decodePendingQuestion,
  mergeRestoredQuestions,
} from "../features/sessions/pending-questions";

/** The body the daemon puts on `question_asked`, and keeps in presence. */
function askedBody(id: string, question = "Which document?") {
  return {
    id,
    questions: [{ header: "Doc", question, options: [{ label: "PRD" }, { label: "Spec" }] }],
    tool: { callID: "call-1" },
  };
}

/** A presence frame as the daemon publishes it, decoded the way the app does. */
function presenceWith(sessionId: string, requestIds: string[]): ActorPresenceSnapshot {
  const bytes = toBinary(
    ActorPresenceSchema,
    create(ActorPresenceSchema, {
      online: true,
      liveSessions: [
        create(LiveSessionSchema, {
          sessionId,
          pendingQuestions: requestIds.map((id) =>
            create(PendingQuestionSchema, {
              requestId: id,
              payloadJson: JSON.stringify(askedBody(id)),
            }),
          ),
        }),
      ],
    }),
  );
  return decodeActorPresence(bytes)!;
}

describe("mergeRestoredQuestions", () => {
  it("shows a question the agent is waiting on that this screen never saw fire", () => {
    const shown = mergeRestoredQuestions({
      live: [],
      presenceByAgentId: new Map([["agent-1", presenceWith("s1", ["ui_1"])]]),
      sessionId: "s1",
      settledIds: new Set(),
    });
    expect(shown).toEqual([
      {
        id: "ui_1",
        agentActorId: "agent-1",
        questions: [
          {
            id: "0",
            header: "Doc",
            question: "Which document?",
            options: [
              { label: "PRD", description: "" },
              { label: "Spec", description: "" },
            ],
            allowsMultiple: false,
          },
        ],
      },
    ]);
  });

  it("keeps the live copy first and does not show a question twice", () => {
    const live = [decodePendingQuestion(askedBody("ui_1", "live copy"), "agent-1")!];
    const shown = mergeRestoredQuestions({
      live,
      presenceByAgentId: new Map([["agent-1", presenceWith("s1", ["ui_1", "ui_2"])]]),
      sessionId: "s1",
      settledIds: new Set(),
    });
    expect(shown.map((q) => q.id)).toEqual(["ui_1", "ui_2"]);
    expect(shown[0].questions[0].question).toBe("live copy");
  });

  it("does not bring back a question this screen saw settled", () => {
    const shown = mergeRestoredQuestions({
      live: [],
      presenceByAgentId: new Map([["agent-1", presenceWith("s1", ["ui_1"])]]),
      sessionId: "s1",
      settledIds: new Set(["ui_1"]),
    });
    expect(shown).toEqual([]);
  });

  it("ignores other sessions and unreadable payloads", () => {
    const broken: ActorPresenceSnapshot = {
      ...presenceWith("s1", []),
      liveSessions: [
        {
          ...presenceWith("s1", []).liveSessions[0],
          pendingQuestions: [{ requestId: "ui_9", payloadJson: "{not json" }],
        },
      ],
    };
    const shown = mergeRestoredQuestions({
      live: [],
      presenceByAgentId: new Map([
        ["agent-1", presenceWith("s2", ["ui_1"])],
        ["agent-2", broken],
      ]),
      sessionId: "s1",
      settledIds: new Set(),
    });
    expect(shown).toEqual([]);
  });
});
