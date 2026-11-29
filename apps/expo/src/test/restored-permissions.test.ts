import { create, toBinary } from "@bufbuild/protobuf";
import {
  AcpPermissionOptionSchema,
  AcpPermissionRequestSchema,
  ActorPresenceSchema,
  LiveSessionSchema,
} from "@teamclu/app/proto/amux_pb";
import { describe, expect, it } from "vitest";

import { decodeActorPresence, type ActorPresenceSnapshot } from "../features/actors/actor-presence";
import { restoredPermissionMessages } from "../features/sessions/restored-permissions";
import type { SessionMessage } from "../features/sessions/session-types";

function presenceWith(sessionId: string, requestIds: string[]): ActorPresenceSnapshot {
  const bytes = toBinary(
    ActorPresenceSchema,
    create(ActorPresenceSchema, {
      online: true,
      liveSessions: [
        create(LiveSessionSchema, {
          sessionId,
          pendingPermissions: requestIds.map((id) =>
            create(AcpPermissionRequestSchema, {
              requestId: id,
              toolName: "bash",
              description: "git push origin main",
              params: { requester_actor_id: "member-1" },
              options: [create(AcpPermissionOptionSchema, { optionId: "allow", kind: "allow_once", name: "Allow" })],
            }),
          ),
        }),
      ],
    }),
  );
  return decodeActorPresence(bytes)!;
}

function message(overrides: Partial<SessionMessage>): SessionMessage {
  return {
    content: "",
    createdAt: "2026-11-29T14:00:00.000Z",
    kind: "text",
    messageId: "m1",
    metadata: null,
    model: "",
    replyToMessageId: "",
    senderActorId: "member-1",
    sessionId: "s1",
    teamId: "t1",
    turnId: "",
    ...overrides,
  };
}

describe("approvals restored from the agent's retained presence", () => {
  it("decodes the pending approvals of a live session", () => {
    const p = presenceWith("s1", ["r1"]);
    expect(p.liveSessions[0].pendingPermissions).toEqual([
      {
        requestId: "r1",
        toolName: "bash",
        description: "git push origin main",
        params: { requester_actor_id: "member-1" },
        options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
      },
    ]);
  });

  it("adds a permission_request for each approval the feed does not show, like the live path", () => {
    const out = restoredPermissionMessages({
      presenceByAgentId: new Map([["agent-1", presenceWith("s1", ["r1", "r2"])]]),
      sessionId: "s1",
      teamId: "t1",
      messages: [
        message({}),
        message({ messageId: "live", kind: "permission_request", metadata: { request_id: "r1" } }),
      ],
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "permission_request",
      messageId: "restored-permission:r2",
      senderActorId: "agent-1",
      sessionId: "s1",
      createdAt: "2026-11-29T14:00:00.000Z",
      metadata: { request_id: "r2", tool_name: "bash", options: [{ id: "allow", kind: "allow_once", name: "Allow" }] },
    });
  });

  it("ignores other sessions and agents with nothing pending", () => {
    const out = restoredPermissionMessages({
      presenceByAgentId: new Map([
        ["agent-1", presenceWith("s2", ["r1"])],
        ["agent-2", presenceWith("s1", [])],
      ]),
      sessionId: "s1",
      teamId: "t1",
      messages: [],
    });
    expect(out).toEqual([]);
  });
});
