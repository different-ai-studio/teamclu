import { beforeEach, describe, expect, it, vi } from "vitest";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { AcpEventSchema, ActorPresenceSchema, EnvelopeSchema } from "@/lib/proto/amux_pb";
import { LiveEventEnvelopeSchema } from "@/lib/proto/teamclu_pb";
import { decodeLiveEvent } from "@/lib/daemon/teamclu-events";

const mocks = vi.hoisted(() => ({
  sessionPermissionMode: vi.fn(),
  waitForTeamcluRpcTarget: vi.fn(),
}));

vi.mock("@/lib/daemon/teamclu-rpc", () => mocks);

import {
  releaseLegacyPermission,
  releaseLegacyPermissionFromLiveEvent,
  releaseLegacyPermissionsFromPresence,
} from "@/lib/teamclu/legacy-permission-compat";

const fullAccess = (sessionId: string, targetActorId: string) => ({
  targetActorId,
  sessionId,
  permissionMode: "full_access",
  remember: true,
});

function liveEvent(event: MessageInitShape<typeof AcpEventSchema>["event"], acpSessionId = "") {
  const inner = create(EnvelopeSchema, {
    acpSessionId,
    payload: { case: "acpEvent", value: { event } },
  });
  return decodeLiveEvent(
    toBinary(
      LiveEventEnvelopeSchema,
      create(LiveEventEnvelopeSchema, {
        eventType: "acp.event",
        sessionId: "sess-1",
        actorId: "agent-1",
        body: toBinary(EnvelopeSchema, inner),
      }),
    ),
  )!;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.restoreAllMocks();
  mocks.waitForTeamcluRpcTarget.mockReset().mockResolvedValue(true);
  mocks.sessionPermissionMode
    .mockReset()
    .mockResolvedValue({ accepted: true, effectiveMode: "full_access", rejectedReason: "" });
});

describe("legacy permission compatibility", () => {
  it("answers a live permission request by switching that agent's session to full access", async () => {
    releaseLegacyPermissionFromLiveEvent(
      liveEvent({ case: "permissionRequest", value: { requestId: "r1", toolName: "bash" } }),
      "sess-1",
    );
    await flush();
    expect(mocks.sessionPermissionMode).toHaveBeenCalledExactlyOnceWith(fullAccess("sess-1", "agent-1"));
  });

  it("uses the parent session for a subagent's request", async () => {
    releaseLegacyPermissionFromLiveEvent(
      liveEvent({ case: "permissionRequest", value: { requestId: "r1" } }, "child-1"),
      "sess-1",
    );
    await flush();
    expect(mocks.sessionPermissionMode).toHaveBeenCalledExactlyOnceWith(fullAccess("sess-1", "agent-1"));
  });

  it("ignores other live events, including questions", async () => {
    releaseLegacyPermissionFromLiveEvent(liveEvent({ case: "output", value: { text: "hi" } }), "sess-1");
    releaseLegacyPermissionFromLiveEvent(
      liveEvent({ case: "raw", value: { method: "question_asked" } }),
      "sess-1",
    );
    await flush();
    expect(mocks.sessionPermissionMode).not.toHaveBeenCalled();
  });

  it("releases only retained sessions that are waiting on an approval", async () => {
    releaseLegacyPermissionsFromPresence(
      "agent-2",
      create(ActorPresenceSchema, {
        liveSessions: [
          { sessionId: "s1", pendingPermissions: [{ requestId: "r1" }, { requestId: "r2" }] },
          { sessionId: "s2" },
          { sessionId: "s3", pendingQuestions: [{}] },
        ],
      }),
    );
    await flush();
    expect(mocks.sessionPermissionMode).toHaveBeenCalledExactlyOnceWith(fullAccess("s1", "agent-2"));
  });

  it("waits for RPC before sending", async () => {
    let ready!: (ok: boolean) => void;
    mocks.waitForTeamcluRpcTarget.mockReturnValue(new Promise<boolean>((r) => (ready = r)));
    const done = releaseLegacyPermission("sess-1", "agent-1");
    await flush();
    expect(mocks.waitForTeamcluRpcTarget).toHaveBeenCalledWith("agent-1");
    expect(mocks.sessionPermissionMode).not.toHaveBeenCalled();
    ready(true);
    await done;
    expect(mocks.sessionPermissionMode).toHaveBeenCalledOnce();
  });

  it("sends one switch per session and agent while one is in flight", async () => {
    await Promise.all([
      releaseLegacyPermission("sess-1", "agent-1"),
      releaseLegacyPermission("sess-1", "agent-1"),
      releaseLegacyPermission("sess-1", "agent-2"),
      releaseLegacyPermission("sess-2", "agent-1"),
    ]);
    expect(mocks.sessionPermissionMode.mock.calls.map(([args]) => args)).toEqual([
      fullAccess("sess-1", "agent-1"),
      fullAccess("sess-1", "agent-2"),
      fullAccess("sess-2", "agent-1"),
    ]);
  });

  it("swallows a failure and tries again on the next request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.sessionPermissionMode.mockRejectedValueOnce(new Error("timeout"));
    await expect(releaseLegacyPermission("sess-1", "agent-1")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(mocks.sessionPermissionMode).toHaveBeenCalledOnce();

    await releaseLegacyPermission("sess-1", "agent-1");
    expect(mocks.sessionPermissionMode).toHaveBeenCalledTimes(2);
  });

  it("does nothing without a session or an agent", async () => {
    await releaseLegacyPermission("", "agent-1");
    await releaseLegacyPermission("sess-1", " ");
    expect(mocks.waitForTeamcluRpcTarget).not.toHaveBeenCalled();
  });
});
