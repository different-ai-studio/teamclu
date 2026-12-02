import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import {
  ActorPresenceSchema,
  AcpPermissionRequestSchema,
  LiveSessionSchema,
} from "@/lib/proto/amux_pb";

const mocks = vi.hoisted(() => ({
  handle: vi.fn(() => Promise.resolve()),
  held: {} as Record<string, { pendingPermissionsByRequestId: Record<string, unknown> }>,
  resolved: new Set<string>(),
}));

vi.mock("@/lib/teamclu/handle-acp-permission-request", () => ({
  handleAcpPermissionRequest: mocks.handle,
}));
vi.mock("@/stores/v2-streaming-store", () => ({
  useV2StreamingStore: { getState: () => ({ byKey: mocks.held }) },
}));
vi.mock("@/lib/teamclu/handle-session-event-permission-resolved", () => ({
  wasPermissionRecentlyResolved: (id: string) => mocks.resolved.has(id),
}));

import { restorePendingPermissionsFromPresence } from "@/lib/teamclu/restore-pending-permissions";

function presence(sessions: Array<{ id: string; pending: string[] }>) {
  return create(ActorPresenceSchema, {
    liveSessions: sessions.map((s) =>
      create(LiveSessionSchema, {
        sessionId: s.id,
        pendingPermissions: s.pending.map((rid) =>
          create(AcpPermissionRequestSchema, {
            requestId: rid,
            toolName: "bash",
            description: "git push",
            params: { requester_actor_id: "member-1" },
          }),
        ),
      }),
    ),
  });
}

describe("approvals restored from the daemon's retained snapshot", () => {
  beforeEach(() => {
    mocks.handle.mockClear();
    mocks.held = {};
    mocks.resolved.clear();
  });

  it("hands each pending approval to the live handler, keyed to its session", () => {
    const n = restorePendingPermissionsFromPresence(
      "agent-1",
      presence([{ id: "s1", pending: ["r1", "r2"] }, { id: "s2", pending: [] }]),
    );
    expect(n).toBe(2);
    expect(mocks.handle).toHaveBeenCalledWith({
      sessionId: "s1",
      agentActorId: "agent-1",
      request: expect.objectContaining({ requestId: "r1", toolName: "bash", requesterActorId: "member-1" }),
    });
  });

  it("leaves alone what this client already holds or saw resolved", () => {
    mocks.held["s1::agent-1"] = { pendingPermissionsByRequestId: { r1: {} } };
    mocks.resolved.add("r2");
    const n = restorePendingPermissionsFromPresence("agent-1", presence([{ id: "s1", pending: ["r1", "r2", "r3"] }]));
    expect(n).toBe(1);
    expect(mocks.handle).toHaveBeenCalledTimes(1);
    expect((mocks.handle.mock.calls[0] as unknown as [{ request: { requestId: string } }])[0].request.requestId).toBe("r3");
  });
});
