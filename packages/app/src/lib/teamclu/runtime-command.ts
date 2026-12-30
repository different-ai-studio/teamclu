import { create, toBinary } from "@bufbuild/protobuf";
import {
  AcpAnswerQuestionSchema,
  AcpCancelSchema,
  AcpCommandSchema,
  RuntimeCommandEnvelopeSchema,
} from "@/lib/proto/amux_pb";
import type { RuntimeCommandEnvelope } from "@/lib/proto/amux_pb";

export type RuntimeCommandMqtt = {
  publish: (topic: string, bytes: Uint8Array, retain?: boolean) => Promise<void>;
};

type RuntimeCommandSenderDeps = {
  mqtt: RuntimeCommandMqtt;
  /**
   * Session-addressed dispatch over `rpc/req`. Preferred over publishing to
   * `runtime/{runtimeId}/commands`, which has no reply path — a command aimed
   * at a spawn the daemon no longer knows is dropped silently, which is how a
   * stop button stopped working (docs/debug/interrupt-agent-stale-runtime.md).
   *
   * Resolves false when the session is cold (no attachment). Omitted when the
   * caller has no session id yet — then the MQTT topic is used instead.
   * RPC errors are not silently re-routed to that topic.
   */
  rpc?: (input: {
    targetActorId: string;
    sessionId: string;
    envelope: RuntimeCommandEnvelope;
  }) => Promise<boolean>;
  teamId: string;
  peerId: string;
  senderActorId?: string | null;
  commandId?: () => string;
  nowSeconds?: () => number;
};

type RuntimeCancelInput = {
  targetActorId: string;
  runtimeId: string;
  /** Preferred address. Falls back to `runtimeId` topic routing when absent. */
  sessionId?: string;
};

export type RuntimeAnswerQuestionInput = {
  targetActorId: string;
  runtimeId: string;
  /** Preferred address. Falls back to `runtimeId` topic routing when absent. */
  sessionId?: string;
  requestId: string;
  /** `[[selected labels], ...]` — one array per question, in order. */
  answers: string[][];
  reject?: boolean;
};

export type RuntimeCommandSender = {
  sendAnswerQuestion: (input: RuntimeAnswerQuestionInput) => Promise<void>;
  sendCancel: (input: RuntimeCancelInput) => Promise<void>;
};

/** The daemon answered and holds no attachment for the session. */
export function isColdSessionError(error: unknown): boolean {
  return error instanceof Error && /no live attachment for session/.test(error.message);
}

/**
 * The agent stopped waiting for this question before the answer arrived (its
 * attachment was detached). The answer can no longer reach it.
 */
export class QuestionNoLongerPendingError extends Error {
  constructor(
    readonly sessionId: string,
    /** The answer as plain text, already placed in the session's composer draft. */
    readonly draftText: string,
  ) {
    super(`question no longer pending for session ${sessionId}`);
    this.name = "QuestionNoLongerPendingError";
  }
}

function required(value: string | null | undefined, label: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw new Error(`${label} is required`);
  return trimmed;
}

export function runtimeCommandsTopic(teamId: string, actorId: string, runtimeId: string): string {
  return `amux/${teamId}/${actorId}/runtime/${runtimeId}/commands`;
}

export function createRuntimeCommandSender(
  deps: RuntimeCommandSenderDeps,
): RuntimeCommandSender {
  return {
    async sendAnswerQuestion(input) {
      const teamId = required(deps.teamId, "team id");
      const targetActorId = required(input.targetActorId, "target actor id");
      const runtimeId = required(input.runtimeId, "runtime id");
      const requestId = required(input.requestId, "request id");
      const peerId = required(deps.peerId, "peer id");
      const acpCommand = create(AcpCommandSchema, {
        command: {
          case: "answerQuestion",
          value: create(AcpAnswerQuestionSchema, {
            requestId,
            answersJson: JSON.stringify(input.answers ?? []),
            reject: !!input.reject,
          }),
        },
      });
      const senderActorId = deps.senderActorId?.trim() ?? "";
      const envelope = create(RuntimeCommandEnvelopeSchema, {
        runtimeId,
        actorId: targetActorId,
        peerId,
        commandId: deps.commandId?.() ?? crypto.randomUUID(),
        timestamp: BigInt(Math.floor(deps.nowSeconds?.() ?? Date.now() / 1000)),
        senderActorId,
        acpCommand,
      });

      await dispatch(deps, teamId, targetActorId, runtimeId, input.sessionId, envelope, {
        onRpcTransportFailure: "mqtt-fallback",
      });
    },

    async sendCancel(input) {
      const teamId = required(deps.teamId, "team id");
      const targetActorId = required(input.targetActorId, "target actor id");
      const runtimeId = required(input.runtimeId, "runtime id");
      const peerId = required(deps.peerId, "peer id");
      const acpCommand = create(AcpCommandSchema, {
        command: {
          case: "cancel",
          value: create(AcpCancelSchema, {}),
        },
      });
      const senderActorId = deps.senderActorId?.trim() ?? "";
      const envelope = create(RuntimeCommandEnvelopeSchema, {
        runtimeId,
        actorId: targetActorId,
        peerId,
        commandId: deps.commandId?.() ?? crypto.randomUUID(),
        timestamp: BigInt(Math.floor(deps.nowSeconds?.() ?? Date.now() / 1000)),
        senderActorId,
        acpCommand,
      });

      await dispatch(deps, teamId, targetActorId, runtimeId, input.sessionId, envelope, {
        onRpcTransportFailure: "throw",
      });
    },
  };
}

type DispatchOptions = {
  /**
   * When the RPC *channel* throws (not initialized, broker down), cancel
   * stays loud (`throw`) so a stop never looks like a silent no-op.
   * Answer-question retries once then publishes on the spawn-keyed
   * MQTT topic — a stuck question is worse than a best-effort delivery
   * (issue #783). Cold-session (`dispatched === false`) always throws.
   */
  onRpcTransportFailure: "throw" | "mqtt-fallback";
};

/**
 * Send by (actor, session) when both a session id and an RPC dispatcher are
 * available; otherwise fall back to the per-spawn commands topic.
 *
 * Cold-session answers (`dispatched === false`) never fall back — that is
 * how cancel learned the session was dead. Transport errors are per-command:
 * cancel throws; answer may MQTT-fallback with the spawn
 * `runtimeId` (never the session UUID as a topic segment).
 */
async function dispatch(
  deps: RuntimeCommandSenderDeps,
  teamId: string,
  targetActorId: string,
  runtimeId: string,
  sessionId: string | undefined,
  envelope: RuntimeCommandEnvelope,
  options: DispatchOptions,
): Promise<void> {
  const session = sessionId?.trim() ?? "";
  if (deps.rpc && session) {
    const maxAttempts = options.onRpcTransportFailure === "mqtt-fallback" ? 2 : 1;
    let lastTransportError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const dispatched = await deps.rpc({ targetActorId, sessionId: session, envelope });
        if (!dispatched) {
          // The daemon answered and holds nothing for this session — it is cold.
          // Surfacing this is the entire point of moving onto a channel with a
          // reply path; the old topic swallowed it.
          throw new Error(`no live attachment for session ${session}`);
        }
        return;
      } catch (error) {
        if (isColdSessionError(error)) {
          throw error;
        }
        lastTransportError = error;
      }
    }
    if (options.onRpcTransportFailure === "mqtt-fallback") {
      await publishSpawnCommands(deps, teamId, targetActorId, runtimeId, envelope);
      return;
    }
    throw lastTransportError;
  }
  await publishSpawnCommands(deps, teamId, targetActorId, runtimeId, envelope);
}

async function publishSpawnCommands(
  deps: RuntimeCommandSenderDeps,
  teamId: string,
  targetActorId: string,
  runtimeId: string,
  envelope: RuntimeCommandEnvelope,
): Promise<void> {
  await deps.mqtt.publish(
    runtimeCommandsTopic(teamId, targetActorId, runtimeId),
    toBinary(RuntimeCommandEnvelopeSchema, envelope),
    false,
  );
}
