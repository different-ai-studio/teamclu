import { fromBinary } from "@bufbuild/protobuf";
import { RuntimeCommandEnvelopeSchema } from "@/lib/proto/amux_pb";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeCommandSender } from "@/lib/teamclu/runtime-command";

describe("runtime command sender", () => {
  it("publishes an answer_question ACP command to the runtime command topic", async () => {
    const mqtt = { publish: vi.fn().mockResolvedValue(undefined) };
    const sender = createRuntimeCommandSender({
      mqtt,
      teamId: "team-1",
      peerId: "teamclu-desktop-member-1",
      senderActorId: "member-actor-1",
      commandId: () => "command-1",
      nowSeconds: () => 1_779_430_400,
    });

    await sender.sendAnswerQuestion({
      targetActorId: "actor-1",
      runtimeId: "rt-abcd",
      requestId: "q-1",
      answers: [["yes"]],
    });

    expect(mqtt.publish).toHaveBeenCalledTimes(1);
    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [
      string,
      Uint8Array,
      boolean,
    ];
    expect(topic).toBe("amux/team-1/actor-1/runtime/rt-abcd/commands");
    expect(retain).toBe(false);

    const envelope = fromBinary(RuntimeCommandEnvelopeSchema, bytes);
    expect(envelope.runtimeId).toBe("rt-abcd");
    expect(envelope.actorId).toBe("actor-1");
    expect(envelope.peerId).toBe("teamclu-desktop-member-1");
    expect(envelope.commandId).toBe("command-1");
    expect(envelope.timestamp).toBe(1_779_430_400n);
    expect(envelope.senderActorId).toBe("member-actor-1");
    expect(envelope.acpCommand?.command.case).toBe("answerQuestion");
    if (envelope.acpCommand?.command.case !== "answerQuestion") {
      throw new Error("expected answerQuestion command");
    }
    expect(envelope.acpCommand.command.value.requestId).toBe("q-1");
    expect(envelope.acpCommand.command.value.answersJson).toBe('[["yes"]]');
  });

  it("publishes a cancel ACP command to the runtime command topic", async () => {
    const mqtt = { publish: vi.fn().mockResolvedValue(undefined) };
    const sender = createRuntimeCommandSender({
      mqtt,
      teamId: "team-1",
      peerId: "teamclu-desktop-member-1",
      senderActorId: "member-actor-1",
      commandId: () => "command-2",
      nowSeconds: () => 1_779_430_400,
    });

    await sender.sendCancel({
      targetActorId: "actor-1",
      runtimeId: "rt-abcd",
    });

    expect(mqtt.publish).toHaveBeenCalledTimes(1);
    const [topic, bytes, retain] = mqtt.publish.mock.calls[0] as [
      string,
      Uint8Array,
      boolean,
    ];
    expect(topic).toBe("amux/team-1/actor-1/runtime/rt-abcd/commands");
    expect(retain).toBe(false);

    const envelope = fromBinary(RuntimeCommandEnvelopeSchema, bytes);
    expect(envelope.runtimeId).toBe("rt-abcd");
    expect(envelope.actorId).toBe("actor-1");
    expect(envelope.commandId).toBe("command-2");
    expect(envelope.acpCommand?.command.case).toBe("cancel");
  });
});
