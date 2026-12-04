import { getBackend } from "@/lib/backend";
import i18n from "@/lib/i18n";
import {
  resolveAgentDevicePresence,
  type AgentDevicePresence,
} from "@/lib/agent/agent-device-reachability";
import { ensureSessionLiveSubscribed } from "@/lib/session/session-live-subscriptions";
import {
  startAgentRuntimesAsync,
  type RuntimeStartFailure,
  type RuntimeStartFailureCode,
} from "@/lib/session/session-create";
import {
  lastRpcResponseAt,
  pingAgentLiveness,
  setModel,
  waitForTeamcluRpcIdentity,
  waitForTeamcluRpcReady,
} from "@/lib/daemon/teamclu-rpc";
import { getKnownLocalDaemonActorId } from "@/lib/daemon/local-daemon-identity";
import {
  isFullyLocal,
  planAgentTransports,
  resolveAgentTransport,
} from "@/lib/teamclu/agent-transport";
import {
  resolveSessionAttachmentEntry,
  useRuntimeStateStore,
} from "@/stores/runtime-state-store";
import { RuntimeLifecycle } from "@/lib/proto/amux_pb";
import {
  resolveRuntimeStateEntryForAgent,
  runtimeTargetsForSession,
} from "@/lib/agent/runtime-state-resolve";
import { resolveSessionWorkspaceHintForRuntimeStart } from "@/lib/teamclu/resolve-runtime-start-workspace";
import {
  recordRuntimeEnsureAttempt,
  isRuntimeEnsureWakeReason,
  shouldSkipAlreadyReadyRuntimeEnsure,
  waitForWakeRuntimeRetain,
} from "@/lib/teamclu/runtime-ensure-scheduler";
import {
  DEVICE_PRESENCE_GATE_TIMEOUT_MS,
  REMOTE_DAEMON_PROBE_TIMEOUT_MS,
  REMOTE_DAEMON_RECENT_RESPONSE_MS,
  RUNTIME_START_RPC_TIMEOUT_MS,
} from "@/lib/teamclu/runtime-rpc-timeouts";
import { sessionFlowError, sessionFlowLog } from "@/lib/session/session-flow-log";
import {
  classifyRuntimeFailureReason,
  isActiveTurnRefusal,
  isCancelledRuntimeFailure,
  isRuntimeRpcTimeout,
  isTransientRuntimeNetworkFailure,
  reportRuntimeEnsureCrash,
  reportRuntimeRpcNotReady,
  reportRuntimeStartFailure,
  type RuntimeErrorContext,
} from "@/lib/telemetry/runtime-error-report";
import { useWorkspaceStore } from "@/stores/workspace";
import { useActorPresenceStore } from "@/stores/actor-presence-store";
import { useMqttReconnectStore } from "@/stores/mqtt-reconnect";

export type { AgentDevicePresence };
export { resolveAgentDevicePresence };

type InFlightEntry = { promise: Promise<void>; startedAt: number };
const inFlight = new Map<string, InFlightEntry>();

function logDebug(
  eventCase: string,
  payload: unknown,
  opts?: { sessionId?: string; topic?: string; actorId?: string },
): void {
  void import("@/stores/acp-debug-store").then(({ useAcpDebugStore }) => {
    useAcpDebugStore.getState().append({
      sessionId: opts?.sessionId ?? "",
      topic: opts?.topic ?? "(client)",
      actorId: opts?.actorId ?? "",
      eventCase,
      payload,
    });
  });
}

async function ensureAgentIsSessionParticipant(sessionId: string, agentActorId: string): Promise<void> {
  const participants = await getBackend().sessionMembers.listParticipants(sessionId);
  if (participants.some((p) => p.id === agentActorId)) return;
  await getBackend().sessionMembers.addParticipant(sessionId, agentActorId);
  sessionFlowLog("ensure_agent_runtime.participant_added", { sessionId, agentActorId });
  logDebug("client:participant_added", { sessionId, agentActorId }, { sessionId, actorId: agentActorId });
}

/**
 * Transport-layer reasons ("rpc timeout after 20000ms", "mqtt disconnected",
 * "teamclu-rpc not initialized") are client-side strings, not daemon
 * diagnostics: they say nothing the localized copy does not, and they reached
 * zh-CN users as raw English (#2145). Real daemon text still falls through.
 */
function localizedTransportDescription(reason: string, shortId: string): string | null {
  switch (classifyRuntimeFailureReason(reason)) {
    case "rpc_timeout":
    case "local_rpc_timeout":
      return i18n.t("daemon.agentRuntime.rpcTimeoutDesc", { shortId });
    case "mqtt_disconnected":
      return i18n.t("daemon.agentRuntime.transportOfflineDesc");
    case "rpc_not_initialized":
      return i18n.t("daemon.agentRuntime.rpcNotReadyDesc");
    default:
      return null;
  }
}

function failureDescription(failure: RuntimeStartFailure): string {
  const shortId = failure.agentActorId.slice(0, 8);
  const trimmed = failure.reason.trim();
  const transport = localizedTransportDescription(trimmed, shortId);
  // Stable daemon marker (opencode supervisor / pi process spawn): the
  // configured runtime for the daemon's team is not installed on that device.
  // Localize into an actionable message instead of showing the raw ENOENT.
  const binaryMissing = /agent_binary_missing\(([a-z0-9_.-]+)\)/i.exec(trimmed);
  if (binaryMissing) {
    return i18n.t("daemon.agentRuntime.binaryMissingDesc", { agent: binaryMissing[1] });
  }
  switch (failure.code) {
    case "device_offline":
      return i18n.t("daemon.agentRuntime.deviceOfflineDesc", { shortId });
    case "transport_offline":
      return i18n.t("daemon.agentRuntime.transportOfflineDesc");
    case "workspace_rpc_timeout":
      return trimmed || i18n.t("daemon.agentRuntime.workspaceRpcTimeoutDesc", { shortId });
    case "workspace_ensure_failed":
      return trimmed || i18n.t("daemon.agentRuntime.workspaceEnsureFailedDesc", { shortId });
    case "session_participant_failed":
      return i18n.t("daemon.agentRuntime.sessionParticipantFailedDesc", {
        shortId,
        reason: trimmed || i18n.t("errors.unknownError", "Unknown error"),
      });
    case "session_workspace_unbound":
      return i18n.t("daemon.agentRuntime.sessionWorkspaceUnboundDesc", { shortId });
    case "runtime_rejected":
    case "runtime_rpc_failed":
      return transport ?? (trimmed || i18n.t("daemon.agentRuntime.notStartedDesc", { shortId }));
    case "host_capacity_timeout":
      return i18n.t("daemon.agentRuntime.hostCapacityDesc");
    default:
      return transport ?? (trimmed || i18n.t("daemon.agentRuntime.notStartedDesc", { shortId }));
  }
}

function runtimeStartToastId(agentActorId: string): string {
  return `runtime-start-failed-${agentActorId}`;
}

/** One pending "dismiss when ACTIVE" watcher per agent toast id. */
const toastRecoveryWatchers = new Map<string, () => void>();

function isAttachmentActive(agentActorId: string, sessionId: string): boolean {
  const entry = resolveSessionAttachmentEntry(
    agentActorId,
    sessionId,
    useRuntimeStateStore.getState().byRuntimeId,
  );
  return entry?.info.state === RuntimeLifecycle.ACTIVE;
}

/**
 * A slow daemon usually finishes the start after the RPC gave up and publishes
 * an ACTIVE retain. Close the "retrying" toast then, so it does not outlive the
 * problem it describes (#2145). Bounded by the toast's own lifetime.
 */
function dismissToastWhenRuntimeActive(
  dismiss: (id: string) => void,
  agentActorId: string,
  sessionId: string,
  lifetimeMs: number,
): void {
  const toastId = runtimeStartToastId(agentActorId);
  toastRecoveryWatchers.get(toastId)?.();
  if (isAttachmentActive(agentActorId, sessionId)) {
    dismiss(toastId);
    return;
  }
  let unsubscribe: () => void = () => {};
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    if (toastRecoveryWatchers.get(toastId) === stop) toastRecoveryWatchers.delete(toastId);
  };
  const timer = setTimeout(stop, lifetimeMs);
  unsubscribe = useRuntimeStateStore.subscribe(() => {
    if (!isAttachmentActive(agentActorId, sessionId)) return;
    dismiss(toastId);
    stop();
  });
  toastRecoveryWatchers.set(toastId, stop);
}

const RUNTIME_START_TOAST_DURATION_MS = 8000;

/** Exported for tests; every production call site is in this module. */
export function notifyRuntimeStartFailures(
  failures: RuntimeStartFailure[],
  context: RuntimeErrorContext = {},
): void {
  if (failures.length === 0) return;
  for (const failure of failures) {
    reportRuntimeStartFailure(failure, context);
    logDebug(
      "client:runtime_start_failed",
      failure,
      { actorId: failure.agentActorId },
    );
  }
  // Offline presence is already persistent in the selected-agent status.
  // Client-cancelled requests and daemon → Cloud API network failures are
  // retried by the recoverable-runtime tick. An active-turn refusal is not a
  // failure at all — the runtime is up and mid-turn, and `failureDescription`
  // would put the raw daemon string ("workspace has active turn: <uuid>") under
  // a "未启动" title for a session that is working normally. Keep these in
  // debug logs, but do not surface expected states as error toasts.
  const toastable = failures.filter(
    (f) =>
      f.code !== "device_offline" &&
      !isCancelledRuntimeFailure(f.reason) &&
      !isActiveTurnRefusal(f.reason) &&
      !isTransientRuntimeNetworkFailure(f.reason),
  );
  if (toastable.length === 0) return;
  void import("sonner").then(({ toast }) => {
    for (const failure of toastable) {
      const options = {
        id: runtimeStartToastId(failure.agentActorId),
        description: failureDescription(failure),
        duration: RUNTIME_START_TOAST_DURATION_MS,
      };
      // A timeout means "slow", not "not started": the retry tick re-ensures
      // and the daemon usually finishes anyway. Say so, and close the toast
      // once the runtime is ACTIVE (#2145).
      if (isRuntimeRpcTimeout(failure.reason)) {
        toast.warning(i18n.t("daemon.agentRuntime.rpcTimeoutTitle"), options);
        const sessionId = context.sessionId?.trim();
        if (sessionId) {
          dismissToastWhenRuntimeActive(
            (id) => toast.dismiss(id),
            failure.agentActorId,
            sessionId,
            RUNTIME_START_TOAST_DURATION_MS,
          );
        }
        continue;
      }
      const titleKey =
        failure.code === "host_capacity_timeout"
          ? "daemon.agentRuntime.hostCapacityTitle"
          : "daemon.agentRuntime.notStartedTitle";
      toast.error(i18n.t(titleKey), options);
    }
  });
}

/**
 * Retained presence says `online` for up to ~45s after a remote daemon goes
 * silent (sleep, network drop, hang): the broker only publishes the LWT once
 * MQTT keepalive lapses. Measured at 43s on self-host. In that window a
 * runtimeStart sits out its full 20s timeout. A short probe tells a silent
 * daemon from a live one first (#2151).
 *
 * Only a daemon that advertises `fastLiveness` is probed. It answers the ping
 * off its message pump, so a daemon busy with another runtimeStart still
 * answers at once. An older daemon would queue the probe behind that work and
 * read as offline while alive (#2157), so it is not probed at all — it keeps
 * the pre-#2151 behaviour.
 *
 * A daemon that answered any RPC in the last moment is not probed again, the
 * local daemon is judged by its own HTTP signals, and a probe that fails for
 * any reason other than a timeout does not block — the gate stays fail-open.
 */
async function isSilentRemoteDaemon(agentActorId: string): Promise<boolean> {
  if (getKnownLocalDaemonActorId() === agentActorId) return false;
  if (useActorPresenceStore.getState().byActorId[agentActorId]?.fastLiveness !== true) {
    return false;
  }
  const lastResponse = lastRpcResponseAt(agentActorId);
  if (lastResponse !== undefined && Date.now() - lastResponse < REMOTE_DAEMON_RECENT_RESPONSE_MS) {
    return false;
  }
  const result = await pingAgentLiveness({
    targetActorId: agentActorId,
    timeoutMs: REMOTE_DAEMON_PROBE_TIMEOUT_MS,
  });
  return result === "unreachable";
}

async function gateAgentsForRuntimeStart(
  agentActorIds: string[],
): Promise<{ eligible: string[]; failures: RuntimeStartFailure[] }> {
  const failures: RuntimeStartFailure[] = [];
  const eligible: string[] = [];

  for (const agentActorId of agentActorIds) {
    const presence = await resolveAgentDevicePresence(agentActorId, {
      timeoutMs: DEVICE_PRESENCE_GATE_TIMEOUT_MS,
    });
    if (presence === "offline") {
      failures.push({
        agentActorId,
        code: "device_offline",
        reason: "device offline",
      });
      continue;
    }
    if (await isSilentRemoteDaemon(agentActorId)) {
      // Same outcome as an LWT-offline device: no toast, and the retry tick
      // tries again once the daemon is back.
      failures.push({
        agentActorId,
        code: "device_offline",
        reason: `device offline: no answer to liveness probe within ${REMOTE_DAEMON_PROBE_TIMEOUT_MS}ms`,
      });
      continue;
    }
    eligible.push(agentActorId);
  }

  return { eligible, failures };
}

type EnsureAgentRuntimeArgs = {
  sessionId: string;
  teamId: string;
  agentActorIds: string[];
  modelId?: string;
  modelIdByAgent?: Record<string, string>;
  /** Cloud workspace UUID captured at send time — passed through to runtimeStart. */
  workspaceIdHint?: string;
  reason?: string;
  /**
   * The caller's intent postdates any ensure already running for these agents —
   * the seat moved under it. Wait for that ensure, then start again, instead of
   * sharing a result resolved from the seat as it was.
   */
  afterInFlight?: boolean;
  /**
   * Session-scoped agent → runtime_id bindings. Wake/skip uses these so a
   * live spawn on another session cannot suppress ensure for this session.
   */
  sessionRuntimeByAgent?: ReadonlyMap<string, string>;
};

type EnsureRuntimeThenSetModelArgs = {
  sessionId: string;
  teamId: string;
  agentActorId: string;
  modelId: string;
};

/**
 * Model-picker path: ask the daemon for the live spawn via runtimeStart
 * (dedup reuse when still alive), then setModel with that authoritative
 * runtimeId. Never resolves spawn id from MQTT/DB hints — those go stale
 * across daemon restarts while the UI still looks "ready".
 */
export async function ensureRuntimeThenSetModel(
  args: EnsureRuntimeThenSetModelArgs,
): Promise<{ runtimeId: string }> {
  try {
    return await runEnsureRuntimeThenSetModel(args);
  } catch (error) {
    reportRuntimeEnsureCrash(error, {
      sessionId: args.sessionId,
      teamId: args.teamId,
      agentActorId: args.agentActorId,
      trigger: "set_model",
    });
    throw error;
  }
}

async function runEnsureRuntimeThenSetModel(
  args: EnsureRuntimeThenSetModelArgs,
): Promise<{ runtimeId: string }> {
  const agentActorId = args.agentActorId.trim();
  const modelId = args.modelId.trim();
  if (!args.sessionId || !args.teamId || !agentActorId || !modelId) {
    throw new Error("sessionId, teamId, agentActorId, and modelId are required");
  }

  // Decide the transport ONCE, before any gate. A local agent is driven over
  // loopback `/v1/rpc`, so none of the broker preconditions below apply to it.
  const transport = await resolveAgentTransport(agentActorId);

  if (transport !== "local") {
    const mqttConnected = useMqttReconnectStore.getState().connected;
    if (mqttConnected === false) {
      throw new Error("mqtt disconnected");
    }
  }

  // The loopback path needs an identity to build the request, but not the MQTT
  // response subscription — which is wired behind the broker connection and so
  // never becomes ready when the broker is unreachable.
  const rpcReady =
    transport === "local"
      ? await waitForTeamcluRpcIdentity(20_000)
      : await waitForTeamcluRpcReady(20_000);
  if (!rpcReady) {
    throw new Error("teamclu RPC not ready");
  }

  const { eligible, failures: gateFailures } = await gateAgentsForRuntimeStart([agentActorId]);
  if (gateFailures.length > 0) {
    throw new Error(gateFailures[0]!.reason || "device offline");
  }
  if (eligible.length === 0) {
    throw new Error("agent not eligible for runtimeStart");
  }

  try {
    await ensureAgentIsSessionParticipant(args.sessionId, agentActorId);
  } catch (error) {
    // Do NOT continue to runtimeStart. `sessions` is participant-only RLS, so a
    // daemon that is not a participant cannot read the session and the start
    // fails with "session not found" — which reads as data loss rather than a
    // permission step that did not happen.
    sessionFlowError("ensure_runtime_then_set_model.add_participant_failed", error, {
      sessionId: args.sessionId,
      agentActorId,
    });
    const failure: RuntimeStartFailure = {
      agentActorId,
      code: "session_participant_failed",
      reason: error instanceof Error ? error.message : String(error),
    };
    reportRuntimeStartFailure(failure, { sessionId: args.sessionId, teamId: args.teamId });
    throw new Error(failureDescription(failure), { cause: error });
  }

  const localWorkspacePath = useWorkspaceStore.getState().workspacePath?.trim() || null;
  let localDaemonActorId: string | null = null;
  const { isTauri } = await import("@/lib/utils");
  if (isTauri()) {
    try {
      const { getLocalDaemonActorId } = await import("@/lib/daemon/daemon-agent-admin");
      localDaemonActorId = await getLocalDaemonActorId();
    } catch {
      localDaemonActorId = null;
    }
  }
  const workspaceIdHint =
    (await resolveSessionWorkspaceHintForRuntimeStart({
      teamId: args.teamId,
      localWorkspacePath,
      sessionId: args.sessionId,
      agentActorIds: [agentActorId],
      localDaemonActorId,
    })) || undefined;

  sessionFlowLog("ensure_runtime_then_set_model.begin", {
    sessionId: args.sessionId,
    teamId: args.teamId,
    agentActorId,
    modelId,
    workspaceIdHint: workspaceIdHint ?? null,
  });

  const { failures, runtimeIdsByAgent } = await startAgentRuntimesAsync({
    sessionId: args.sessionId,
    teamId: args.teamId,
    agentActorIds: [agentActorId],
    modelId,
    workspaceIdHint,
    rpcTimeoutMs: RUNTIME_START_RPC_TIMEOUT_MS,
    suppressWorkspaceToast: true,
    // Apply below so callers observe setModel failures (start path swallows them).
    skipModelApply: true,
  });
  if (failures.length > 0) {
    throw new Error(failures[0]!.reason || "runtimeStart failed");
  }

  const runtimeId = runtimeIdsByAgent[agentActorId]?.trim();
  if (!runtimeId) {
    throw new Error("runtimeStart did not return a runtime id");
  }

  await setModel({
    targetActorId: agentActorId,
    runtimeId,
    modelId,
    timeoutMs: RUNTIME_START_RPC_TIMEOUT_MS,
  });

  sessionFlowLog("ensure_runtime_then_set_model.ok", {
    sessionId: args.sessionId,
    teamId: args.teamId,
    agentActorId,
    runtimeId,
    modelId,
  });
  return { runtimeId };
}

/**
 * Idempotent: ensure session live subscription, session membership, and
 * daemon runtimeStart for each agent. Safe to call on @-mention and on send.
 *
 * Wake/focus/reconnect reasons skip only when THIS session's bound spawn is
 * already ACTIVE with models. Create/send paths always proceed so a new
 * session can bind. When the caller omits sessionRuntimeByAgent on a wake
 * path, we load runtime-targets before deciding to skip.
 *
 * After MQTT rewiring clears `byRuntimeId`, wake ensures wait briefly for
 * session attachments to refill before calling runtimeStart — otherwise a
 * remote agent that is already fine looks cold and the client toasts a
 * 20s RPC timeout.
 */
export async function ensureAgentRuntimesForSession(args: EnsureAgentRuntimeArgs): Promise<void> {
  // Narrowed below to the locally-reachable subset when the broker is down.
  let agentActorIds = [...new Set(args.agentActorIds.map((id) => id.trim()).filter(Boolean))];
  if (!args.sessionId || !args.teamId || agentActorIds.length === 0) return;

  const reason = args.reason ?? "unknown";

  let sessionRuntimeByAgent = args.sessionRuntimeByAgent;
  if (!sessionRuntimeByAgent && isRuntimeEnsureWakeReason(reason)) {
    try {
      const rows = runtimeTargetsForSession(
        args.sessionId,
        useRuntimeStateStore.getState().byRuntimeId,
      );
      const map = new Map<string, string>();
      for (const row of rows) {
        const agentId = row.agent_id?.trim();
        const runtimeId = row.runtime_id?.trim();
        if (agentId && runtimeId && !map.has(agentId)) {
          map.set(agentId, runtimeId);
        }
      }
      sessionRuntimeByAgent = map;
    } catch (error) {
      sessionFlowError("ensure_agent_runtime.runtime_targets_failed", error, {
        sessionId: args.sessionId,
        reason,
      });
      // Fail open: without bindings we must not skip on a global-live guess.
      sessionRuntimeByAgent = new Map();
    }
  }

  if (shouldSkipAlreadyReadyRuntimeEnsure(agentActorIds, reason, sessionRuntimeByAgent)) {
    sessionFlowLog("ensure_agent_runtime.skip_already_ready", {
      sessionId: args.sessionId,
      teamId: args.teamId,
      reason,
      agentActorIds,
    });
    return;
  }

  // Empty store after MQTT rewiring: wait for retains before ensuring.
  if (isRuntimeEnsureWakeReason(reason)) {
    const waitResult = await waitForWakeRuntimeRetain({
      sessionId: args.sessionId,
      agentActorIds,
    });
    if (waitResult.stillNeeded.length === 0) {
      sessionFlowLog("ensure_agent_runtime.skip_already_ready", {
        sessionId: args.sessionId,
        teamId: args.teamId,
        reason,
        agentActorIds,
        afterRetainWait: true,
        waitStatus: waitResult.status,
      });
      return;
    }
    if (waitResult.stillNeeded.length < agentActorIds.length) {
      sessionFlowLog("ensure_agent_runtime.retain_wait_partial", {
        sessionId: args.sessionId,
        reason,
        waitedFor: agentActorIds,
        stillNeeded: waitResult.stillNeeded,
        waitStatus: waitResult.status,
      });
    }
    agentActorIds = waitResult.stillNeeded;
  }

  const key = `${args.sessionId}::${agentActorIds.slice().sort().join(",")}`;

  const existing = inFlight.get(key);
  if (existing) {
    if (!args.afterInFlight) return existing.promise;
    await existing.promise.catch(() => {});
  }

  const errorContext: RuntimeErrorContext = {
    sessionId: args.sessionId,
    teamId: args.teamId,
    trigger: reason,
  };

  const work = (async () => {
    logDebug(
      "client:ensure_runtime_begin",
      { reason, agentActorIds, teamId: args.teamId },
      { sessionId: args.sessionId, topic: `ensure/${args.sessionId}` },
    );

    // Resolve the transport for the whole batch up front, so a run cannot be
    // half-local. Agents on loopback are unaffected by the broker being down.
    const transportPlan = await planAgentTransports(agentActorIds);
    const allLocal = isFullyLocal(transportPlan);

    try {
      const mqttConnected = useMqttReconnectStore.getState().connected;
      if (mqttConnected === false && transportPlan.mqtt.length > 0) {
        // Fail only the agents that actually need the broker. When some are
        // local, they continue below — reporting them as transport_offline
        // would be false, and stopping the batch would strand a daemon that is
        // running on this very machine.
        const transportFailures: RuntimeStartFailure[] = transportPlan.mqtt.map((agentActorId) => ({
          agentActorId,
          code: "transport_offline" as RuntimeStartFailureCode,
          reason: "mqtt disconnected",
        }));
        notifyRuntimeStartFailures(transportFailures, errorContext);
        logDebug(
          "client:transport_offline",
          { mqttConnected, blocked: transportPlan.mqtt, proceedingLocal: transportPlan.local },
          { sessionId: args.sessionId },
        );
        if (transportPlan.local.length === 0) return;
        agentActorIds = transportPlan.local;
      }

      // Live subscriptions ride MQTT; a local-only run has no broker to
      // subscribe on and must not be blocked waiting for one.
      if (!allLocal) {
        await ensureSessionLiveSubscribed(args.teamId, args.sessionId);
      }
    } catch (error) {
      sessionFlowError("ensure_agent_runtime.live_subscribe_failed", error, args);
      logDebug("client:live_subscribe_failed", { error: String(error) }, { sessionId: args.sessionId });
    }

    const rpcReady = allLocal
      ? await waitForTeamcluRpcIdentity(20_000)
      : await waitForTeamcluRpcReady(20_000);
    if (!rpcReady) {
      logDebug("client:rpc_not_ready", { waitedMs: 20_000 }, { sessionId: args.sessionId });
      reportRuntimeRpcNotReady(20_000, errorContext);
      void import("sonner").then(({ toast }) => {
        toast.error(i18n.t("daemon.agentRuntime.rpcNotReadyTitle"), {
          description: i18n.t("daemon.agentRuntime.rpcNotReadyDesc"),
        });
      });
      return;
    }

    const { eligible: gatedAgents, failures: gateFailures } =
      await gateAgentsForRuntimeStart(agentActorIds);
    if (gateFailures.length > 0) {
      notifyRuntimeStartFailures(gateFailures, errorContext);
    }
    if (gatedAgents.length === 0) {
      logDebug("client:ensure_runtime_all_gated", { gateFailures }, { sessionId: args.sessionId });
      return;
    }

    // Agents whose participant row could not be created are dropped from the
    // batch rather than started anyway. `sessions` is participant-only RLS, so
    // starting them would fail in the daemon as "session not found", blaming the
    // session instead of the permission step that actually failed.
    const participantFailures: RuntimeStartFailure[] = [];
    const eligible = (
      await Promise.all(
        gatedAgents.map(async (agentActorId) => {
          try {
            await ensureAgentIsSessionParticipant(args.sessionId, agentActorId);
            return agentActorId;
          } catch (error) {
            sessionFlowError("ensure_agent_runtime.add_participant_failed", error, {
              sessionId: args.sessionId,
              agentActorId,
            });
            logDebug("client:add_participant_failed", { agentActorId, error: String(error) }, {
              sessionId: args.sessionId,
              actorId: agentActorId,
            });
            participantFailures.push({
              agentActorId,
              code: "session_participant_failed",
              reason: error instanceof Error ? error.message : String(error),
            });
            return null;
          }
        }),
      )
    ).filter((agentActorId): agentActorId is string => agentActorId !== null);

    if (participantFailures.length > 0) {
      notifyRuntimeStartFailures(participantFailures, errorContext);
    }
    if (eligible.length === 0) {
      logDebug(
        "client:ensure_runtime_all_participant_failed",
        { participantFailures },
        { sessionId: args.sessionId },
      );
      return;
    }

    const localWorkspacePath = useWorkspaceStore.getState().workspacePath?.trim() || null
    let localDaemonActorId: string | null = null
    const { isTauri } = await import("@/lib/utils")
    if (isTauri()) {
      try {
        const { getLocalDaemonActorId } = await import("@/lib/daemon/daemon-agent-admin")
        localDaemonActorId = await getLocalDaemonActorId()
      } catch {
        localDaemonActorId = null
      }
    }
    const workspaceIdHint =
      args.workspaceIdHint?.trim() ||
      (await resolveSessionWorkspaceHintForRuntimeStart({
        teamId: args.teamId,
        localWorkspacePath,
        sessionId: args.sessionId,
        agentActorIds: eligible,
        localDaemonActorId,
      })) ||
      undefined

    recordRuntimeEnsureAttempt(args.sessionId, eligible);

    logDebug(
      "client:runtime_start_batch",
      {
        agentActorIds: eligible,
        modelId: args.modelId ?? null,
        workspaceIdHint: workspaceIdHint ?? null,
        localWorkspacePath,
      },
      { sessionId: args.sessionId, topic: `rpc/runtimeStart/${args.sessionId}` },
    );
    sessionFlowLog("ensure_agent_runtime.workspace_resolved", {
      sessionId: args.sessionId,
      teamId: args.teamId,
      reason,
      workspaceIdHint: workspaceIdHint ?? null,
      localWorkspacePath,
    });

    const { failures: runtimeFailures } = await startAgentRuntimesAsync({
      sessionId: args.sessionId,
      teamId: args.teamId,
      agentActorIds: eligible,
      modelId: args.modelId,
      modelIdByAgent: args.modelIdByAgent,
      workspaceIdHint,
      rpcTimeoutMs: RUNTIME_START_RPC_TIMEOUT_MS,
      suppressWorkspaceToast: true,
    });
    notifyRuntimeStartFailures(runtimeFailures, errorContext);

    const retainDeadline = Date.now() + 12_000;
    while (Date.now() < retainDeadline) {
      const byRuntimeId = useRuntimeStateStore.getState().byRuntimeId;
      const missing = eligible.filter((id) => {
        const entry = resolveRuntimeStateEntryForAgent(id, byRuntimeId);
        return !entry || entry.info.availableModels.length === 0;
      });
      if (missing.length === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    for (const agentActorId of eligible) {
      const entry = resolveRuntimeStateEntryForAgent(
        agentActorId,
        useRuntimeStateStore.getState().byRuntimeId,
      );
      logDebug(
        entry ? "client:runtime_state_observed" : "client:runtime_state_missing",
        entry
          ? {
              agentActorId,
              runtimeId: entry.info.runtimeId,
              agentType: entry.info.agentType,
              availableModelIds: entry.info.availableModels.map((m) => m.id),
            }
          : { agentActorId, waitedMs: 12_000 },
        { sessionId: args.sessionId, actorId: agentActorId },
      );
    }

    logDebug(
      "client:runtime_start_batch_done",
      { agentActorIds: eligible },
      { sessionId: args.sessionId, topic: `rpc/runtimeStart/${args.sessionId}` },
    );
  })().catch((error) => {
    sessionFlowError("ensure_agent_runtime.failed", error, args);
    reportRuntimeEnsureCrash(error, errorContext);
    logDebug("client:ensure_runtime_failed", { error: String(error) }, { sessionId: args.sessionId });
    void import("sonner").then(({ toast }) => {
      toast.error(i18n.t("daemon.agentRuntime.startFailedTitle"), {
        description: error instanceof Error ? error.message : String(error),
      });
    });
    throw error;
  });

  const entry: InFlightEntry = { promise: work, startedAt: Date.now() };
  inFlight.set(key, entry);
  try {
    await work;
  } finally {
    if (inFlight.get(key) === entry) {
      inFlight.delete(key);
    }
  }
}
