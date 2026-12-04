import { AgentStatus } from "@/lib/proto/amux_pb";
import { isTerminalAgentStatus } from "@/lib/stream/live-agent-stream";
import {
  resolveSessionAttachmentEntry,
  type RuntimeStateEntry,
} from "@/stores/runtime-state-store";
import { isStreamInterruptible, type AgentStreamEntry } from "@/stores/v2-streaming-store";

/**
 * Finds live turns that have gone quiet.
 *
 * After ACP Idle the composer waits 20s for the daemon AGENT_REPLY, then
 * closes the dock. This sweep does not close a turn that is still
 * `streaming` on silence alone: a dropped Idle must not look like
 * agent_settled. The exception is `agent-offline` — the agent's device LWT
 * says it is gone — which the caller marks interrupted.
 */
type StaleLiveStream = {
  sessionId: string;
  actorId: string;
  /**
   * `runtime-terminal`: the runtime retain proves the turn ended.
   * `agent-offline`: the agent's device has been offline (LWT) for longer
   * than the grace window with no stream event — the turn cannot finish.
   */
  reason: "runtime-terminal" | "silent" | "agent-offline";
};

/** How the agent's device looks right now; `offlineSince` is when the
 * offline retain arrived (null when not offline / unknown). */
export type AgentPresenceProbe = (actorId: string) => {
  presence: "online" | "offline" | "unknown";
  offlineSince: number | null;
};

/**
 * Device offline this long, with no stream event either, ends the turn. Long
 * enough to ride out an MQTT reconnect (the daemon republishes `online: true`
 * on reconnect), short enough that a dead daemon no longer leaves a reply
 * spinning forever.
 */
export const AGENT_OFFLINE_INTERRUPT_GRACE_MS = 20_000;

/**
 * A stream event proves the daemon is alive whatever a stale retain says, so
 * both the offline retain and the last event must be older than the grace.
 */
export function isAgentOfflineForTurn(args: {
  presence: "online" | "offline" | "unknown";
  offlineSince: number | null;
  lastStreamUpdate: number;
  now: number;
  graceMs?: number;
}): boolean {
  const grace = args.graceMs ?? AGENT_OFFLINE_INTERRUPT_GRACE_MS;
  if (args.presence !== "offline" || args.offlineSince == null) return false;
  if (args.now - args.offlineSince < grace) return false;
  return args.now - args.lastStreamUpdate >= grace;
}

/** Silence this long, with nothing in flight, means the turn is gone. Generous
 * on purpose: a long tool call is silent too, and cutting a live turn short is
 * worse than a late recovery. */
export const STREAM_SILENCE_RECOVERY_MS = 120_000;

/** How often the client re-checks live docks against runtime state. */
export const STALE_STREAM_SWEEP_MS = 5_000;

function hasToolCallInFlight(entry: AgentStreamEntry): boolean {
  return (entry.toolCalls ?? []).some(
    (call) => call.status === "calling" || call.status === "waiting",
  );
}

export function findStaleLiveStreams(args: {
  byKey: Record<string, AgentStreamEntry>;
  byRuntimeId: Record<string, RuntimeStateEntry>;
  now: number;
  silenceMs?: number;
  /** When given, turns whose agent device went offline are reported too. */
  presenceOf?: AgentPresenceProbe;
  offlineGraceMs?: number;
}): StaleLiveStream[] {
  const silenceMs = args.silenceMs ?? STREAM_SILENCE_RECOVERY_MS;
  const stale: StaleLiveStream[] = [];

  for (const entry of Object.values(args.byKey)) {
    // Checked first, against every open dock (a `streaming` entry can be
    // `active: false` after an early statusChange), and before the ACTIVE /
    // tool-in-flight guards: a dead daemon's runtime retain stays ACTIVE and
    // its last tool stays "calling" forever.
    if (args.presenceOf && isStreamInterruptible(entry)) {
      const { presence, offlineSince } = args.presenceOf(entry.actorId);
      if (
        isAgentOfflineForTurn({
          presence,
          offlineSince,
          lastStreamUpdate: entry.lastUpdate,
          now: args.now,
          graceMs: args.offlineGraceMs,
        })
      ) {
        stale.push({
          sessionId: entry.sessionId,
          actorId: entry.actorId,
          reason: "agent-offline",
        });
        continue;
      }
    }

    if (!entry.active) continue;
    const runtime = resolveSessionAttachmentEntry(
      entry.actorId,
      entry.sessionId,
      args.byRuntimeId,
    );

    // Actor state is retained and can be replayed on reconnect. Only the
    // current session's attachment can prove this live turn ended; sibling
    // sessions for the same actor are unrelated.
    if (
      runtime &&
      isTerminalAgentStatus(runtime.info.status) &&
      runtime.statusChangedAt > entry.lastUpdate
    ) {
      stale.push({
        sessionId: entry.sessionId,
        actorId: entry.actorId,
        reason: "runtime-terminal",
      });
      continue;
    }

    if (runtime?.info.status === AgentStatus.ACTIVE) continue;
    if (hasToolCallInFlight(entry)) continue;
    if (args.now - entry.lastUpdate > silenceMs) {
      stale.push({
        sessionId: entry.sessionId,
        actorId: entry.actorId,
        reason: "silent",
      });
    }
  }

  return stale;
}
