import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AgentType } from "@teamclu/app/proto/amux_pb";
import {
  AddWorkspaceResultSchema,
  DaemonUpdateResultSchema,
  RemoveWorkspaceResultSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  RuntimeStartResultSchema,
  RuntimeStopResultSchema,
} from "@teamclu/app/proto/teamclu_pb";
import { describe, expect, it, vi } from "vitest";

import { createRuntimeRpcClient } from "../lib/teamclu/runtime-rpc";

function createFakeMqtt() {
  const handlers = new Map<string, (payload: Uint8Array, topic: string) => void>();
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn((filter: string, handler: (payload: Uint8Array, topic: string) => void) => {
      handlers.set(filter, handler);
      return () => handlers.delete(filter);
    }),
    emit(filter: string, payload: Uint8Array, topic = filter) {
      handlers.get(filter)?.(payload, topic);
    },
  };
}

describe("runtime rpc client", () => {
  it("publishes runtime_start to the target actor and listens on the requester's reply topic", async () => {
    const mqtt = createFakeMqtt();
    const rpc = createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-1",
      requesterClientId: () => "client-1",
    });

    const promise = rpc.runtimeStart({
      targetActorId: "actor-1",
      workspaceId: "workspace-1",
      worktree: "/tmp/repo",
      sessionId: "session-1",
      agentType: AgentType.CODEX,
      initialPrompt: "",
    });

    // The daemon replies on the requester's actor namespace, not the target's.
    expect(mqtt.subscribe).toHaveBeenCalledWith(
      "amux/team-1/member-1/rpc/res",
      expect.any(Function),
    );
    expect(mqtt.publish).toHaveBeenCalledTimes(1);

    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [
      string,
      Uint8Array,
      boolean,
    ];
    expect(topic).toBe("amux/team-1/actor-1/rpc/req");
    expect(retain).toBe(false);

    const request = fromBinary(RpcRequestSchema, bytes);
    expect(request.requestId).toBe("request-1");
    expect(request.requesterActorId).toBe("member-1");
    expect(request.requesterClientId).toBe("client-1");
    expect(request.method.case).toBe("runtimeStart");
    if (request.method.case !== "runtimeStart") {
      throw new Error("expected runtimeStart request");
    }
    expect(request.method.value).toMatchObject({
      workspaceId: "workspace-1",
      worktree: "/tmp/repo",
      sessionId: "session-1",
      agentType: AgentType.CODEX,
    });

    const result = create(RuntimeStartResultSchema, {
      accepted: true,
      runtimeId: "runtime-1",
      sessionId: "session-1",
    });
    const response = create(RpcResponseSchema, {
      requestId: "request-1",
      success: true,
      result: { case: "runtimeStartResult", value: result },
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, response),
    );

    await expect(promise).resolves.toMatchObject({
      accepted: true,
      runtimeId: "runtime-1",
      sessionId: "session-1",
    });
  });

  it("rejects a daemon runtime_start refusal", async () => {
    const mqtt = createFakeMqtt();
    const rpc = createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-2",
      requesterClientId: () => "client-1",
    });

    const promise = rpc.runtimeStart({
      targetActorId: "actor-1",
      workspaceId: "workspace-1",
      worktree: "/tmp/repo",
      sessionId: "session-1",
      agentType: AgentType.CLAUDE_CODE,
    });

    const result = create(RuntimeStartResultSchema, {
      accepted: false,
      rejectedReason: "workspace missing",
    });
    const response = create(RpcResponseSchema, {
      requestId: "request-2",
      success: true,
      result: { case: "runtimeStartResult", value: result },
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, response),
    );

    await expect(promise).rejects.toThrow("workspace missing");
  });

  it("publishes runtime_stop to the target actor and resolves the matching response", async () => {
    const mqtt = createFakeMqtt();
    const rpc = createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-stop-1",
      requesterClientId: () => "client-1",
    });

    const promise = rpc.runtimeStop({
      targetActorId: "actor-1",
      runtimeId: "rt-abcd",
    });

    expect(mqtt.subscribe).toHaveBeenCalledWith(
      "amux/team-1/member-1/rpc/res",
      expect.any(Function),
    );
    expect(mqtt.publish).toHaveBeenCalledTimes(1);

    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [
      string,
      Uint8Array,
      boolean,
    ];
    expect(topic).toBe("amux/team-1/actor-1/rpc/req");
    expect(retain).toBe(false);

    const request = fromBinary(RpcRequestSchema, bytes);
    expect(request.requestId).toBe("request-stop-1");
    expect(request.method.case).toBe("runtimeStop");
    if (request.method.case !== "runtimeStop") {
      throw new Error("expected runtimeStop request");
    }
    expect(request.method.value.runtimeId).toBe("rt-abcd");

    const result = create(RuntimeStopResultSchema, { accepted: true });
    const response = create(RpcResponseSchema, {
      requestId: "request-stop-1",
      success: true,
      result: { case: "runtimeStopResult", value: result },
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, response),
    );

    await expect(promise).resolves.toMatchObject({ accepted: true });
  });

  it("publishes add_workspace to the target actor and resolves the matching response", async () => {
    const mqtt = createFakeMqtt();
    const rpc = createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-workspace-1",
      requesterClientId: () => "client-1",
    });

    const promise = rpc.addWorkspace({
      targetActorId: "actor-1",
      path: "/tmp/repo",
    });

    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [
      string,
      Uint8Array,
      boolean,
    ];
    expect(topic).toBe("amux/team-1/actor-1/rpc/req");
    expect(retain).toBe(false);

    const request = fromBinary(RpcRequestSchema, bytes);
    expect(request.requestId).toBe("request-workspace-1");
    expect(request.method.case).toBe("addWorkspace");
    if (request.method.case !== "addWorkspace") {
      throw new Error("expected addWorkspace request");
    }
    expect(request.method.value.path).toBe("/tmp/repo");

    const result = create(AddWorkspaceResultSchema, { accepted: true });
    const response = create(RpcResponseSchema, {
      requestId: "request-workspace-1",
      success: true,
      result: { case: "addWorkspaceResult", value: result },
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, response),
    );

    await expect(promise).resolves.toMatchObject({ accepted: true });
  });

  it("rejects a daemon remove_workspace refusal", async () => {
    const mqtt = createFakeMqtt();
    const rpc = createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-workspace-2",
      requesterClientId: () => "client-1",
    });

    const promise = rpc.removeWorkspace({
      targetActorId: "actor-1",
      workspaceId: "workspace-1",
    });

    const result = create(RemoveWorkspaceResultSchema, {
      accepted: false,
      error: "workspace missing",
    });
    const response = create(RpcResponseSchema, {
      requestId: "request-workspace-2",
      success: true,
      result: { case: "removeWorkspaceResult", value: result },
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, response),
    );

    await expect(promise).rejects.toThrow("workspace missing");
  });
});

describe("runtime rpc client · remove_participant", () => {
  function client(mqtt: ReturnType<typeof createFakeMqtt>) {
    return createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      requestId: () => "request-rp",
      requesterClientId: () => "client-1",
    });
  }

  it("publishes remove_participant to the agent's daemon and resolves on success", async () => {
    const mqtt = createFakeMqtt();
    const promise = client(mqtt).removeParticipant({
      targetActorId: "agent-1",
      sessionId: "session-1",
      actorId: "agent-1",
    });

    const [topic, bytes] = mqtt.publish.mock.calls[0] as [string, Uint8Array, boolean];
    expect(topic).toBe("amux/team-1/agent-1/rpc/req");
    const request = fromBinary(RpcRequestSchema, bytes);
    expect(request.method.case).toBe("removeParticipant");
    if (request.method.case !== "removeParticipant") throw new Error("wrong method");
    expect(request.method.value).toMatchObject({ sessionId: "session-1", actorId: "agent-1" });

    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(RpcResponseSchema, create(RpcResponseSchema, { requestId: "request-rp", success: true })),
    );
    await expect(promise).resolves.toBeUndefined();
  });

  it("rejects with the daemon's error", async () => {
    const mqtt = createFakeMqtt();
    const promise = client(mqtt).removeParticipant({
      targetActorId: "agent-1",
      sessionId: "session-1",
      actorId: "agent-1",
    });
    mqtt.emit(
      "amux/team-1/member-1/rpc/res",
      toBinary(
        RpcResponseSchema,
        create(RpcResponseSchema, { requestId: "request-rp", success: false, error: "not a participant" }),
      ),
    );
    await expect(promise).rejects.toThrow("not a participant");
  });
});

describe("runtime rpc client daemonUpdate", () => {
  function client(mqtt: ReturnType<typeof createFakeMqtt>) {
    return createRuntimeRpcClient({
      mqtt,
      teamId: "team-1",
      requesterActorId: "member-1",
      // Must not be used: the grant's nonce is the request id.
      requestId: () => "generated-id",
    });
  }

  function reply(
    mqtt: ReturnType<typeof createFakeMqtt>,
    fields: Parameters<typeof create<typeof RpcResponseSchema>>[1],
    topic = "amux/team-1/grant-member/rpc/res",
  ) {
    mqtt.emit(topic, toBinary(RpcResponseSchema, create(RpcResponseSchema, fields)));
  }

  it("sends the grant with the nonce as request id and the grant's requester", async () => {
    const mqtt = createFakeMqtt();
    const promise = client(mqtt).daemonUpdate({
      targetActorId: "agent-1",
      grant: "grant-token",
      requestId: "nonce-1",
      requesterActorId: "grant-member",
      install: true,
    });

    expect(mqtt.subscribe).toHaveBeenCalledWith(
      "amux/team-1/grant-member/rpc/res",
      expect.any(Function),
    );
    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [string, Uint8Array, boolean];
    expect(topic).toBe("amux/team-1/agent-1/rpc/req");
    expect(retain).toBe(false);
    const request = fromBinary(RpcRequestSchema, bytes);
    expect(request.requestId).toBe("nonce-1");
    expect(request.requesterActorId).toBe("grant-member");
    expect(request.method.case).toBe("daemonUpdate");
    if (request.method.case !== "daemonUpdate") throw new Error("wrong method");
    expect(request.method.value.managementGrant).toBe("grant-token");
    expect(request.method.value.install).toBe(true);

    // Another request's reply is ignored.
    reply(mqtt, { requestId: "other", success: false, error: "nope" });
    reply(mqtt, {
      requestId: "nonce-1",
      success: true,
      result: {
        case: "daemonUpdateResult",
        value: create(DaemonUpdateResultSchema, {
          currentVersion: "0.9.0",
          latestVersion: "0.9.1",
          status: "started",
          detail: "",
        }),
      },
    });
    await expect(promise).resolves.toMatchObject({
      currentVersion: "0.9.0",
      latestVersion: "0.9.1",
      status: "started",
    });
  });

  it("defaults the requester to the client's actor", async () => {
    const mqtt = createFakeMqtt();
    void client(mqtt)
      .daemonUpdate({ targetActorId: "agent-1", grant: "g", requestId: "nonce-2", install: false })
      .catch(() => {});
    const request = fromBinary(
      RpcRequestSchema,
      (mqtt.publish.mock.calls[0] as [string, Uint8Array])[1],
    );
    expect(request.requesterActorId).toBe("member-1");
    if (request.method.case !== "daemonUpdate") throw new Error("wrong method");
    expect(request.method.value.install).toBe(false);
    expect(mqtt.subscribe).toHaveBeenCalledWith(
      "amux/team-1/member-1/rpc/res",
      expect.any(Function),
    );
  });

  it("rejects with the daemon's error when success is false", async () => {
    const mqtt = createFakeMqtt();
    const promise = client(mqtt).daemonUpdate({
      targetActorId: "agent-1",
      grant: "g",
      requestId: "nonce-3",
      requesterActorId: "grant-member",
      install: false,
    });
    reply(mqtt, { requestId: "nonce-3", success: false, error: "grant expired" });
    await expect(promise).rejects.toThrow("grant expired");
  });

  it("rejects an unexpected result variant", async () => {
    const mqtt = createFakeMqtt();
    const promise = client(mqtt).daemonUpdate({
      targetActorId: "agent-1",
      grant: "g",
      requestId: "nonce-4",
      requesterActorId: "grant-member",
      install: false,
    });
    reply(mqtt, { requestId: "nonce-4", success: true });
    await expect(promise).rejects.toThrow("unexpected result variant");
  });

  it("times out after 30s by default", async () => {
    vi.useFakeTimers();
    try {
      const mqtt = createFakeMqtt();
      const promise = client(mqtt).daemonUpdate({
        targetActorId: "agent-1",
        grant: "g",
        requestId: "nonce-5",
        install: false,
      });
      const assertion = expect(promise).rejects.toThrow("daemon_update timeout after 30000ms");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(mqtt.subscribe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses without a grant or request id", async () => {
    const mqtt = createFakeMqtt();
    await expect(
      client(mqtt).daemonUpdate({ targetActorId: "agent-1", grant: "", requestId: "n", install: false }),
    ).rejects.toThrow("management grant is required");
    await expect(
      client(mqtt).daemonUpdate({ targetActorId: "agent-1", grant: "g", requestId: " ", install: false }),
    ).rejects.toThrow("request id is required");
    expect(mqtt.publish).not.toHaveBeenCalled();
  });
});
