import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { routeToHref, useConnectedAgentsStore, useOnboarding, useTeamMqtt } from "../../../_layout";
import { resolveSlashCommands } from "../../../../src/features/sessions/components/runtime-commands";
import { BUILT_IN_SLASH_COMMANDS } from "../../../../src/features/sessions/components/slash-commands";
import { runtimeInfoByAgentForSession, type ActorPresenceSnapshot } from "../../../../src/features/actors/actor-presence";
import { restoredPermissionMessages } from "../../../../src/features/sessions/restored-permissions";
import type { RuntimeInfo } from "../../../../src/features/actors/connected-agent-types";
import { createActorsApi } from "../../../../src/features/actors/actor-api";
import type { Actor } from "../../../../src/features/actors/actor-types";
import type { SessionMessage } from "../../../../src/features/sessions/session-types";
import {
  mergeRestoredQuestions,
  type PendingAcpQuestion,
} from "../../../../src/features/sessions/pending-questions";
import {
  loadComposerDraft,
  saveComposerDraft,
} from "../../../../src/features/sessions/composer-drafts";
import type { AgentChip } from "../../../../src/features/sessions/components/AgentChipBar";
import {
  endChatMetric,
  markChatMetric,
  startChatMetric,
} from "../../../../src/lib/telemetry/chat-metrics";
import { hydrateReadPositions } from "../../../../src/features/sessions/session-read-position";
import { createOutboxDao } from "../../../../src/features/sessions/outbox-db";
import { createOutboxSender } from "../../../../src/features/sessions/outbox-sender";
import type { OutboxSqliteDb } from "../../../../src/features/sessions/outbox-db";
import { publishOutboxRowViaOptionalMqtt } from "../../../../src/features/sessions/session-outbox-publish";
import { resetOutbox, syncOutboxFromDao } from "../../../../src/features/sessions/outbox-store";
import { createConfiguredSessionsApi } from "../../../../src/features/sessions/api-provider";
import { loadTeamSessionsPreferCache } from "../../../../src/features/sessions/session-cache";
import { removeSessionParticipant } from "../../../../src/features/sessions/remove-participant";
import type { FeedbackKind } from "../../../../src/features/sessions/cloud-api";
import { myFeedbackByMessageId, nextFeedback } from "../../../../src/features/sessions/message-feedback";
import { noteLocalPrompt } from "../../../../src/features/sessions/live-activity-store";
import { loadTurnTrace } from "../../../../src/features/sessions/turn-trace";
import {
  allowOnceOption,
  autoApproveStorageKey,
  permissionOptionsOf,
} from "../../../../src/features/sessions/permission-options";
import { createSessionDetailController } from "../../../../src/features/sessions/session-detail-controller";
import { openingSession } from "../../../../src/features/sessions/opening-session";
import { emptyTimelineState } from "../../../../src/features/sessions/timeline-reducer";
import { createSessionDetailCache } from "../../../../src/features/sessions/session-detail-cache";
import { createStreamingSnapshotStore } from "../../../../src/features/sessions/streaming-snapshot";
import { createSessionMutesApi } from "../../../../src/features/sessions/session-mutes";
import { cloudAccessToken } from "../../../../src/lib/cloud-api/client";
import { SessionDetailScreen } from "../../../../src/features/sessions/screens/SessionDetailScreen";
import { ModelPickerSheet } from "../../../../src/features/sessions/screens/ModelPickerSheet";
import { uploadPastedImage } from "../../../../src/features/sessions/attachment-upload";
import { appendPendingAttachment } from "../../../../src/features/sessions/pending-attachments";
import { ForwardTargetSheet } from "../../../../src/features/sessions/screens/ForwardTargetSheet";
import type { SessionSummary } from "../../../../src/features/sessions/session-types";
import {
  agentBackendDisplayName,
  runtimeStatusName,
} from "../../../../src/features/sessions/agent-runtime-state";
import { impactLight, selectionTick, successTone, warningTone } from "../../../../src/lib/haptics";
import { showToast } from "../../../../src/ui/Toast";
import { cloudAuth } from "../../../../src/lib/auth/cloud-auth";
import { getDb } from "../../../../src/lib/db/sqlite";
import { getKnownMqttUrl } from "../../../../src/lib/mqtt/config";
import {
  createRuntimeCommandSender,
  NotDispatchedError,
  resolvePermissionRuntimeTarget,
} from "../../../../src/lib/teamclu/runtime-command";
import { createRuntimeRpcClient } from "../../../../src/lib/teamclu/runtime-rpc";
import type { TeamMqttClient } from "../../../../src/lib/mqtt/team-mqtt";
import { PrimaryButton } from "../../../../src/ui/button";
import { AppCard } from "../../../../src/ui/card";
import { TextPromptModal } from "../../../../src/ui/TextPromptModal";
import { colors, spacing, typography } from "../../../../src/ui/theme";
import type { SessionDetailControllerState } from "../../../../src/features/sessions/session-detail-controller";
import { SheetModal } from "../../../../src/ui/SheetModal";
import { clearDeliveredSessionNotifications } from "../../../../src/features/notifications/app-icon-badge-sync";

// Module-scoped: one store for the app, not one per controller rebuild.
const streamingSnapshotStore = createStreamingSnapshotStore();

const fallbackDetailState: SessionDetailControllerState = {
  status: "loading",
  session: null,
  messages: [],
  errorMessage: null,
  connectionState: "disconnected",
  composerText: "",
  isSending: false,
  isRefreshing: false,
  sendErrorMessage: null,
  replyTarget: null,
  streamingByAgent: emptyTimelineState().streamingByAgent,
  pendingQuestions: [],
  settledQuestionIds: new Set<string>(),
  canLoadOlder: false,
  isLoadingOlder: false,
  historySettled: false,
};

type RouteRuntimeInfo = {
  dbRuntimeId: string;
  runtimeId: string;
  agentId: string | null;
  status: string;
  currentModel: string | null;
};

function canRenderSessionDetail(
  detailState: SessionDetailControllerState,
): detailState is SessionDetailControllerState & {
  status: "empty" | "ready" | "error";
  session: NonNullable<SessionDetailControllerState["session"]>;
} {
  return (
    detailState.session !== null &&
    (detailState.status === "empty" ||
      detailState.status === "ready" ||
      detailState.status === "error")
  );
}

/** A command error for a toast; "no attachment" gets its translated wording. */
function commandErrorMessage(
  err: unknown,
  fallback: string,
  t: (key: string) => string,
): string {
  if (err instanceof NotDispatchedError) return t("The agent isn't running in this session.");
  return err instanceof Error ? err.message : fallback;
}

export default function SessionDetailRoute() {
  const { t } = useTranslation();
  const router = useRouter();
  const { sessionId: rawSessionId, focusMessageId: rawFocusMessageId } = useLocalSearchParams<{
    sessionId?: string | string[];
    focusMessageId?: string | string[];
  }>();
  // Set when a push opened this screen: the message to scroll to.
  const focusMessageId =
    (Array.isArray(rawFocusMessageId) ? rawFocusMessageId[0] : rawFocusMessageId) || undefined;

  const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;
  const { state } = useOnboarding();
  const teamMqtt = useTeamMqtt();
  const currentTeam = state.currentTeam;
  const href = routeToHref(state.route);
  const [controller, setController] = useState<ReturnType<typeof createSessionDetailController> | null>(
    null,
  );

  // Durable outbox: DAO + sender live here at the route so they survive
  // across controller rebuilds and we can call sender.retry() from UI.
  type OutboxHandle = { dao: ReturnType<typeof createOutboxDao>; sender: ReturnType<typeof createOutboxSender> };
  const outboxRef = useRef<OutboxHandle | null>(null);
  const teamActorsRef = useRef<Actor[]>([]);
  // Tracks message ids sent in this session so onChange can sync them.
  const recentMessageIdsRef = useRef<Set<string>>(new Set());

  const handleBackToList = () => {
    // A real pop, so the list slides back in from the left. `replace` pushed a
    // fresh list over the detail and played the forward animation — back looked
    // like it went the wrong way. Only a detail opened with nothing beneath it
    // (a notification or deep link) still needs the replace.
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace("/(app)/sessions");
  };

  useEffect(() => {
    if (state.route !== "ready" || !sessionId || currentTeam === null) {
      setController(null);
      return;
    }

    // Best-effort mark-as-read: surfaces the session as no-longer-unread the
    // next time the list reloads. Failures are silent — the list re-derives
    // unread state from the (unchanged) read marker anyway.
    if (state.currentMemberActorId) {
      void createConfiguredSessionsApi(cloudAuth).markSessionRead(
        sessionId,
        state.currentMemberActorId,
        null,
      );
    }
    // Opening the session reads it: its pushes are stale (iOS #1608).
    clearDeliveredSessionNotifications(sessionId);

    let cancelled = false;
    // Capture the shared team MQTT client for the outbox sender's send closure.
    // teamMqtt may be null while the root layout is still connecting; in that
    // case the outbox send rejects so the row stays pending and retries after
    // the route rebuilds with a live MQTT adapter.
    const mqttSnapshot = teamMqtt;

    void (async () => {
      // Build the outbox before the controller so load() has it available
      // on the very first call.
      const db = await getDb();
      if (cancelled) return;

      const dao = createOutboxDao(db as unknown as OutboxSqliteDb);
      const sender = createOutboxSender({
        dao,
        send: (row) => {
          // Track this id so onChange can sync its status from the DAO.
          recentMessageIdsRef.current.add(row.messageId);
          return publishOutboxRowViaOptionalMqtt(row, mqttSnapshot).then(() => {
            markChatMetric("chat.send", row.messageId, "published");
            endChatMetric("chat.send", row.messageId);
          });
        },
        onChange: () => {
          void syncOutboxFromDao(dao, Array.from(recentMessageIdsRef.current));
        },
      });
      outboxRef.current = { dao, sender };

      const noOpMqtt: Pick<TeamMqttClient, "subscribe" | "publish" | "onConnectionState"> = {
        subscribe: () => () => {},
        publish: async () => {},
        onConnectionState: () => () => {},
      };

      const nextController = createSessionDetailController({
        api: createConfiguredSessionsApi(cloudAuth),
        cache: createSessionDetailCache(),
        currentMemberActorId: state.currentMemberActorId,
        getAuth: async () => {
          const { data } = await cloudAuth.auth.getSession();
          return {
            accessToken: data.session?.access_token ?? null,
            userId: data.session?.user.id ?? null,
          };
        },
        getTeamActors: () => teamActorsRef.current,
        mqtt: mqttSnapshot ?? noOpMqtt,
        mqttUrl: getKnownMqttUrl(),
        outbox: { dao, sender },
        sessionId,
        streamingSnapshots: streamingSnapshotStore,
        teamId: currentTeam.id,
      });

      if (cancelled) {
        void nextController.dispose();
        return;
      }

      // The screen reads the saved read position synchronously on mount.
      await hydrateReadPositions();
      if (cancelled) {
        void nextController.dispose();
        return;
      }
      setController(nextController);
      await nextController.load();

      // Restore any composer draft saved for this session on a prior visit.
      const draft = await loadComposerDraft(sessionId);
      if (!cancelled && draft.length > 0) {
        nextController.setComposerText(draft);
      }
    })();

    return () => {
      cancelled = true;
      outboxRef.current?.sender.stop();
      outboxRef.current = null;
      recentMessageIdsRef.current = new Set();
      void controller?.dispose();
      resetOutbox();
    };
  }, [currentTeam, sessionId, state.currentMemberActorId, state.route, teamMqtt]);

  // M1: push of this screen → first frame on screen + network history in.
  // The screen marks both; leaving first means no sample.
  useEffect(() => {
    if (!sessionId) return;
    startChatMetric("chat.open_session", sessionId, { endWhenMarked: ["first_frame", "seeded"] });
    return () => endChatMetric("chat.open_session", sessionId, "cancelled");
  }, [sessionId]);

  // Persist composer text per-session as it changes (debounced via ref).
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
    };
  }, []);

  // Where to send someone who can't be here. Returned just before the JSX
  // below, not here: every hook in this component has to run on every render,
  // and returning early skipped the ones after it whenever the route flipped.
  const redirectHref =
    state.route !== "ready"
      ? href ?? "/"
      : !sessionId || currentTeam === null
        ? "/(app)/sessions"
        : null;

  const liveDetailState = useSyncExternalStore(
    controller?.subscribe ?? (() => () => {}),
    controller?.getState ?? (() => fallbackDetailState),
    controller?.getState ?? (() => fallbackDetailState),
  );
  // Opened from the list: paint the screen from the summary the list already
  // had, instead of a "Loading session" card until the disk read lands. The
  // feed stays blank until there is history to show (`historySettled`).
  const openingSummary = useMemo(() => (sessionId ? openingSession(sessionId) : null), [sessionId]);
  const detailState = useMemo<SessionDetailControllerState>(
    () =>
      liveDetailState.status === "loading" && openingSummary
        ? { ...liveDetailState, status: "ready", session: liveDetailState.session ?? openingSummary }
        : liveDetailState,
    [liveDetailState, openingSummary],
  );

  // Save the in-flight streaming buffers on the way out, drop them on the way
  // back in. iOS wires the same pair to `scenePhase`. The snapshot only ever
  // gets read when the OS reclaimed the suspended process — on the common path
  // the foreground handler deletes it before anything can restore it.
  useEffect(() => {
    if (!controller) return;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        void controller.discardBackgroundSnapshot();
        return;
      }
      // "background" on Android and iOS; "inactive" is the iOS transition
      // state, and saving there costs one write for a call banner or app
      // switcher — cheaper than missing the real suspend.
      void controller.flushStreamingForBackground();
    });
    return () => subscription.remove();
  }, [controller]);

  const connectedAgentsStore = useConnectedAgentsStore();
  const emptyAgentsState = useMemo(() => ({
    agents: [],
    presenceByAgentId: new Map() as ReadonlyMap<string, ActorPresenceSnapshot>,
    isLoading: false,
    errorMessage: null,
  }), []);
  const agentsState = useSyncExternalStore(
    (listener) => connectedAgentsStore?.subscribe(listener) ?? (() => {}),
    () => connectedAgentsStore?.getState() ?? emptyAgentsState,
    () => connectedAgentsStore?.getState() ?? emptyAgentsState,
  );
  // Each agent's attachment for THIS session, from its retained ActorPresence.
  const runtimeInfoByAgentId = useMemo(
    () => runtimeInfoByAgentForSession(agentsState.presenceByAgentId, sessionId ?? ""),
    [agentsState.presenceByAgentId, sessionId],
  );
  // Approvals an agent is still waiting on that the live feed never showed
  // here (this phone opened the session after the request fired). Same shape
  // as the live path, so the banner and the answer treat them alike.
  const shownState = useMemo<SessionDetailControllerState>(() => {
    if (detailState.status !== "ready" && detailState.status !== "empty") return detailState;
    const restored = restoredPermissionMessages({
      presenceByAgentId: agentsState.presenceByAgentId,
      sessionId: sessionId ?? "",
      teamId: detailState.session?.teamId ?? "",
      messages: detailState.messages,
    });
    if (restored.length === 0) return detailState;
    return { ...detailState, status: "ready", messages: [...detailState.messages, ...restored] };
  }, [agentsState.presenceByAgentId, detailState, sessionId]);

  const dynamicSlashCommands = useMemo(() => {
    const session = detailState.session;
    if (!session) return [...BUILT_IN_SLASH_COMMANDS];
    const runtimeInfos = session.participantActorIds
      .map((id) => runtimeInfoByAgentId.get(id))
      .filter((r): r is RuntimeInfo => r != null);
    return resolveSlashCommands(runtimeInfos, BUILT_IN_SLASH_COMMANDS);
  }, [detailState.session, runtimeInfoByAgentId]);

  const [teamActors, setTeamActors] = useState<Actor[]>([]);
  const [isMuted, setIsMuted] = useState(false);
  const [isModelPromptOpen, setIsModelPromptOpen] = useState(false);
  const [editingMessage, setEditingMessage] = useState<
    { messageId: string; content: string } | null
  >(null);
  const [resolvedPermissions, setResolvedPermissions] = useState<
    ReadonlyMap<string, boolean>
  >(new Map());
  const [isAnsweringQuestion, setIsAnsweringQuestion] = useState(false);
  const [questionError, setQuestionError] = useState<string | null>(null);
  const userIdRef = useRef<string | null>(null);

  useEffect(() => {
    teamActorsRef.current = teamActors;
  }, [teamActors]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void (async () => {
      const { data } = await cloudAuth.auth.getSession();
      const uid = data.session?.user.id ?? null;
      if (cancelled) return;
      userIdRef.current = uid;
      const mutes = createSessionMutesApi({ getAccessToken: cloudAccessToken(cloudAuth) });
      try {
        const muted = await mutes.isMuted(sessionId);
        if (!cancelled) setIsMuted(muted);
      } catch {
        if (!cancelled) setIsMuted(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  /**
   * Single-runtime fallback used when a command can't name its target agent.
   *
   * This used to be `GET /v1/agents/runtimes?sessionId=…`, which pointed at the
   * `agent_runtimes` table dropped on 2026-08-03 and answers 404 — so the
   * fallback never engaged. The same facts now arrive as retained MQTT state
   * (ADR-0004): if exactly one participating agent has a live runtime, it is
   * unambiguously the fallback.
   */
  const runtimeInfo: RouteRuntimeInfo | null = useMemo(() => {
    const session = detailState.session;
    if (!session) return null;
    const live = session.participantActorIds
      .map((id) => {
        const info = runtimeInfoByAgentId.get(id);
        return info ? { agentId: id, info } : null;
      })
      .filter((entry): entry is { agentId: string; info: RuntimeInfo } => entry != null);
    if (live.length !== 1) return null;
    const [{ agentId, info }] = live;
    return {
      dbRuntimeId: info.runtimeId,
      runtimeId: info.runtimeId,
      agentId,
      status: runtimeStatusName(info.status) ?? "unknown",
      currentModel: info.currentModel || null,
    };
  }, [detailState.session, runtimeInfoByAgentId]);
  useEffect(() => {
    if (!currentTeam?.id) return;
    let cancelled = false;
    void createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
      .listActors(currentTeam.id)
      .then((rows) => {
        if (!cancelled) setTeamActors(rows);
      })
      .catch(() => {
        if (!cancelled) setTeamActors([]);
      });
    return () => {
      cancelled = true;
    };
  }, [currentTeam?.id]);

  const streamingAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const buffer of detailState.streamingByAgent.values()) {
      if (!buffer.isComplete) {
        ids.add(buffer.senderActorId);
      }
    }
    return ids;
  }, [detailState.streamingByAgent]);

  const agentChips: AgentChip[] = useMemo(() => {
    if (!detailState.session) return [];
    const participantIds = new Set(detailState.session.participantActorIds);
    return teamActors
      .filter((actor) => actor.actorType === "agent" && participantIds.has(actor.actorId))
      .map((actor) => ({
        agentId: actor.actorId,
        displayName: actor.displayName,
        runtimeState: streamingAgentIds.has(actor.actorId)
          ? "active" as const
          : "ready" as const,
      }));
  }, [detailState.session, streamingAgentIds, teamActors]);

  const agentParticipantIds = useMemo(() => {
    if (!detailState.session) return [];
    const participantIds = new Set(detailState.session.participantActorIds);
    const ids = new Set<string>();
    for (const actor of teamActors) {
      if (actor.actorType === "agent" && participantIds.has(actor.actorId)) {
        ids.add(actor.actorId);
      }
    }
    for (const agent of agentsState.agents) {
      if (participantIds.has(agent.agentId)) {
        ids.add(agent.agentId);
      }
    }
    return Array.from(ids);
  }, [agentsState.agents, detailState.session, teamActors]);

  // Session participants, not the whole team directory. `@`-ing someone who is
  // not in the session put their actor id into `mention_actor_ids` at send
  // time, addressing a message to a non-participant. Agents come first, as on
  // iOS — they are what a mention is usually reaching for.
  const mentionPool = useMemo(() => {
    const session = detailState.session;
    if (!session) return [];
    const participantIds = new Set(session.participantActorIds);
    const inSession = teamActors.filter((actor) => participantIds.has(actor.actorId));
    const agents = inSession
      .filter((actor) => actor.actorType === "agent")
      .map((actor) => ({
        actorId: actor.actorId,
        displayName: actor.displayName,
        kind: "agent" as const,
        // The backend name only. iOS deliberately omits the lifecycle state:
        // it would be captured at open time and stale seconds later, and the
        // chip bar above the composer carries it live.
        subtitle: agentBackendDisplayName(
          actor.defaultAgentType ?? actor.agentTypes?.[0] ?? null,
        ) || null,
      }));
    const members = inSession
      .filter((actor) => actor.actorType !== "agent")
      .map((actor) => ({
        actorId: actor.actorId,
        displayName: actor.displayName,
        kind: "member" as const,
        subtitle: t("Member"),
      }));
    return [...agents, ...members];
  }, [detailState.session, teamActors]);

  const senderNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const actor of teamActors) {
      map.set(actor.actorId, actor.displayName);
    }
    return map;
  }, [teamActors]);

  // Multi-select "Forward": the transcript waiting for a target session.
  const [forwardText, setForwardText] = useState<string | null>(null);
  const [forwardTargets, setForwardTargets] = useState<SessionSummary[] | null>(null);
  useEffect(() => {
    if (forwardText === null || !currentTeam?.id) return;
    let cancelled = false;
    setForwardTargets(null);
    void loadTeamSessionsPreferCache(currentTeam.id, (id) =>
      createConfiguredSessionsApi(cloudAuth).listSessions(id),
    )
      .then((sessions) => {
        if (cancelled) return;
        setForwardTargets(
          sessions
            .filter((session) => session.sessionId !== sessionId)
            .sort((a, b) =>
              (b.lastMessageAt || b.createdAt).localeCompare(a.lastMessageAt || a.createdAt),
            ),
        );
      })
      .catch(() => {
        if (!cancelled) setForwardTargets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [currentTeam?.id, forwardText, sessionId]);

  const senderAvatars = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const actor of teamActors) {
      map.set(actor.actorId, actor.avatarUrl);
    }
    return map;
  }, [teamActors]);

  const senderAvatarGlyphs = useMemo(() => {
    const map = new Map<string, string>();
    for (const actor of teamActors) {
      if (actor.actorType !== "agent") continue;
      switch (actor.agentKind) {
        case "claude":
          map.set(actor.actorId, "CC");
          break;
        case "opencode":
          map.set(actor.actorId, "OC");
          break;
        case "codex":
          map.set(actor.actorId, "CX");
          break;
        default:
          break;
      }
    }
    return map;
  }, [teamActors]);

  const headerAvatars = useMemo(() => {
    if (!detailState.session) return [];
    const participantIds = new Set(detailState.session.participantActorIds);
    return teamActors
      .filter((actor) => participantIds.has(actor.actorId))
      .slice(0, 3)
      .map((actor) => {
        let initial = actor.displayName.charAt(0).toUpperCase() || "?";
        if (actor.actorType === "agent") {
          switch (actor.agentKind) {
            case "claude":
              initial = "CC";
              break;
            case "opencode":
              initial = "OC";
              break;
            case "codex":
              initial = "CX";
              break;
            default:
              break;
          }
        }
        return {
          actorId: actor.actorId,
          avatarUrl: actor.avatarUrl,
          initial,
        };
      });
  }, [detailState.session, teamActors]);

  const permissionCommandSender = useMemo(() => {
    if (!teamMqtt || !currentTeam?.id || !state.currentMemberActorId) return null;
    return createRuntimeCommandSender({
      rpc: createRuntimeRpcClient({
        mqtt: teamMqtt,
        teamId: currentTeam.id,
        requesterActorId: state.currentMemberActorId,
      }),
      peerId: `teamclu-expo-${state.currentMemberActorId.slice(0, 8)}`,
      senderActorId: state.currentMemberActorId,
    });
  }, [currentTeam?.id, state.currentMemberActorId, teamMqtt]);

  const handlePermissionResponse = async (
    requestId: string,
    message: SessionMessage,
    granted: boolean,
    optionId?: string,
  ) => {
    if (!permissionCommandSender) {
      showToast("error", t("Mobile MQTT is not connected — reconnect and try again."));
      return;
    }

    const fallbackAgentIds =
      agentParticipantIds.length > 0
        ? agentParticipantIds
        : [message.senderActorId, runtimeInfo?.agentId ?? ""].filter(Boolean);
    const target = resolvePermissionRuntimeTarget({
      requestingActorId: message.senderActorId,
      agentParticipantIds: fallbackAgentIds,
      connectedAgents: agentsState.agents,
    });

    if (!target) {
      showToast("error", t("That agent is offline — wait for it to come back and try again."));
      return;
    }

    try {
      await permissionCommandSender.sendPermissionResponse({
        targetActorId: target.actorId,
        sessionId: sessionId ?? "",
        requestId,
        granted,
        optionId,
      });
      setResolvedPermissions((prev) => {
        const next = new Map(prev);
        next.set(requestId, granted);
        return next;
      });
      if (granted) successTone();
      else warningTone();
      showToast("success", granted ? t("Permission allowed") : t("Permission denied"));
    } catch (err) {
      showToast(
        "error",
        commandErrorMessage(err, t("Permission response failed"), t),
      );
    }
  };

  // Thumbs on agent replies — iOS `loadFeedback` / `setFeedback`: my own
  // feedback only, optimistic, rolled back if the server refuses.
  const [feedbackByMessageId, setFeedbackByMessageId] = useState<ReadonlyMap<string, FeedbackKind>>(
    () => new Map(),
  );
  useEffect(() => {
    const me = state.currentMemberActorId;
    if (!sessionId || !me) return;
    let cancelled = false;
    void createConfiguredSessionsApi(cloudAuth)
      .listFeedback(sessionId)
      .then((rows) => {
        if (!cancelled) setFeedbackByMessageId(myFeedbackByMessageId(rows, me));
      })
      .catch(() => {
        // Thumbs just start empty; nothing else depends on them.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, state.currentMemberActorId]);

  const handleFeedback = async (messageId: string, tapped: FeedbackKind) => {
    const me = state.currentMemberActorId;
    if (!me || !currentTeam?.id) return;
    const previous = feedbackByMessageId.get(messageId);
    const target = nextFeedback(previous, tapped);
    const apply = (kind: FeedbackKind | null | undefined) =>
      setFeedbackByMessageId((prev) => {
        const next = new Map(prev);
        if (kind) next.set(messageId, kind);
        else next.delete(messageId);
        return next;
      });
    apply(target);
    selectionTick();
    try {
      const api = createConfiguredSessionsApi(cloudAuth);
      if (target) {
        await api.submitFeedback({
          messageId,
          actorId: me,
          teamId: currentTeam.id,
          sessionId: sessionId ?? null,
          kind: target,
        });
      } else {
        await api.deleteFeedback(messageId, me);
      }
    } catch (err) {
      apply(previous);
      showToast("error", err instanceof Error ? err.message : t("Couldn't save feedback."));
    }
  };

  /** Stop the agent's current turn in this session (iOS `interruptAgent`). */
  const handleAgentInterrupt = async (agentId: string) => {
    if (!permissionCommandSender || !sessionId) {
      showToast("error", t("Mobile MQTT is not connected — reconnect and try again."));
      return;
    }
    try {
      await permissionCommandSender.sendCancel({ targetActorId: agentId, sessionId });
      selectionTick();
      showToast("success", t("Stopped"));
    } catch (err) {
      showToast("error", commandErrorMessage(err, t("Couldn't stop the agent."), t));
    }
  };

  /** The chip's X: take the agent out of this session, after confirming. */
  const handleAgentRemove = (agentId: string) => {
    if (!sessionId) return;
    const name = senderNames.get(agentId) ?? t("this agent");
    Alert.alert(
      t("Remove {{value}} from this session?", { value: name }),
      t("It stops replying here. You can add it back from Members."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Remove"),
          style: "destructive",
          onPress: () => {
            void (async () => {
              try {
                // Cloud delete first (the permission gate), then stop the
                // runtime and drop it from the daemon's roster — iOS #1600.
                const runtime = runtimeInfoByAgentId.get(agentId);
                const requesterActorId = state.currentMemberActorId;
                await removeSessionParticipant(
                  {
                    removeFromCloud: (sid, aid) =>
                      createConfiguredSessionsApi(cloudAuth).removeParticipant(sid, aid),
                    runtimeRpc:
                      teamMqtt && currentTeam?.id && requesterActorId
                        ? createRuntimeRpcClient({
                            mqtt: teamMqtt,
                            teamId: currentTeam.id,
                            requesterActorId,
                          })
                        : null,
                    onDaemonStepError: (step, error) => {
                      console.warn(`[session-detail] remove ${step} failed`, error);
                    },
                  },
                  {
                    sessionId,
                    actorId: agentId,
                    isAgent: true,
                    runtimeId: runtime?.runtimeId ?? null,
                    workspaceId: runtime?.workspaceId ?? null,
                  },
                );
                showToast("success", t("Removed from session"));
              } catch (err) {
                showToast(
                  "error",
                  err instanceof Error ? err.message : t("Couldn't remove participant"),
                );
              }
              // Re-read either way: a refused removal must show the agent back.
              await controller?.load({ preserveExisting: true }).catch(() => {});
            })();
          },
        },
      ],
    );
  };

  // Auto-approve (iOS `Session.autoApprovePermissions`): per session, this
  // device only, and only while the session is open here — the answer comes
  // from this client, so a backgrounded phone can't give it. Only requests
  // that arrive live are answered, never ones replayed from history, and only
  // with a once-scoped allow: permanently widening an agent's permissions is
  // never the toggle's call.
  const [autoApprove, setAutoApprove] = useState(false);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void AsyncStorage.getItem(autoApproveStorageKey(sessionId)).then((value) => {
      if (!cancelled) setAutoApprove(value === "1");
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  const openedAt = useRef(Date.now());
  const autoAnswered = useRef(new Set<string>());
  useEffect(() => {
    if (!autoApprove || !permissionCommandSender) return;
    for (const message of shownState.messages) {
      if (message.kind !== "permission_request") continue;
      const metadata = (message.metadata ?? {}) as Record<string, unknown>;
      const requestId = typeof metadata.request_id === "string" ? metadata.request_id : "";
      if (!requestId || autoAnswered.current.has(requestId) || resolvedPermissions.has(requestId)) continue;
      // A few seconds of slack for clock skew; anything older is history.
      if (Date.parse(message.createdAt) < openedAt.current - 5_000) continue;
      const option = allowOnceOption(permissionOptionsOf(message));
      if (!option) continue;
      autoAnswered.current.add(requestId);
      void handlePermissionResponse(requestId, message, true, option.id);
    }
    // handlePermissionResponse is recreated each render; the ref guards repeats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoApprove, shownState.messages, permissionCommandSender, resolvedPermissions]);

  // Questions that arrived live, plus the ones an agent is still waiting on
  // that this screen never saw fire (opened or reopened after the
  // `question_asked`): without the second half the agent waits on a card
  // nobody on this phone can see.
  const shownQuestions = useMemo(
    () =>
      mergeRestoredQuestions({
        live: detailState.pendingQuestions,
        presenceByAgentId: agentsState.presenceByAgentId,
        sessionId: sessionId ?? "",
        settledIds: detailState.settledQuestionIds,
      }),
    [agentsState.presenceByAgentId, detailState.pendingQuestions, detailState.settledQuestionIds, sessionId],
  );
  const pendingQuestion = shownQuestions[0] ?? null;

  /**
   * Ask the agent's daemon to replay a turn's recorded events. Best-effort: the
   * turn detail already shows whatever this device streamed, so a missing
   * runtime target or a publish failure is not worth interrupting the user for.
   */
  // Finished turns: read the uploaded trace first (iOS #1499); only a turn with
  // no trace falls back to asking the daemon to replay it.
  const [traceEventsByTurnId, setTraceEventsByTurnId] = useState<
    ReadonlyMap<string, SessionMessage[]>
  >(() => new Map());
  const traceLookups = useRef(new Set<string>());
  const requestTurnHistory = async (turnId: string, agentId: string) => {
    if (sessionId && currentTeam?.id && !traceLookups.current.has(turnId)) {
      traceLookups.current.add(turnId);
      const teamId = currentTeam.id;
      try {
        const trace = await loadTurnTrace({
          locate: () =>
            createConfiguredSessionsApi(cloudAuth).turnTraceLocation(teamId, sessionId, turnId),
          ctx: { turnId, agentId, sessionId, teamId },
        });
        if (trace && trace.events.length > 0) {
          setTraceEventsByTurnId((prev) => new Map(prev).set(turnId, trace.events));
          return;
        }
      } catch {
        // Fall through to the daemon replay.
      }
    }
    await requestTurnHistoryFromDaemon(turnId, agentId);
  };

  const requestTurnHistoryFromDaemon = async (turnId: string, agentId: string) => {
    if (!permissionCommandSender) return;
    const fallbackAgentIds =
      agentParticipantIds.length > 0
        ? agentParticipantIds
        : [agentId, runtimeInfo?.agentId ?? ""].filter(Boolean);
    const target = resolvePermissionRuntimeTarget({
      requestingActorId: agentId,
      agentParticipantIds: fallbackAgentIds,
      connectedAgents: agentsState.agents,
    });
    if (!target) return;
    try {
      await permissionCommandSender.sendRequestTurnHistory({
        targetActorId: target.actorId,
        sessionId: sessionId ?? "",
        turnId,
      });
    } catch {
      // Silent: the detail view is still useful without the backfill.
    }
  };

  /**
   * Publish an answer (or rejection) for an opencode question, then drop the
   * card locally. The daemon echoes `question_replied`/`question_rejected`, but
   * waiting on the broker would leave an answered card blocking the composer.
   */
  const handleQuestionResponse = async (
    question: PendingAcpQuestion,
    answers: string[][],
    reject: boolean,
  ) => {
    if (!permissionCommandSender) {
      setQuestionError(t("Mobile MQTT is not connected — reconnect and try again."));
      return;
    }
    const fallbackAgentIds =
      agentParticipantIds.length > 0
        ? agentParticipantIds
        : [question.agentActorId, runtimeInfo?.agentId ?? ""].filter(Boolean);
    const target = resolvePermissionRuntimeTarget({
      requestingActorId: question.agentActorId,
      agentParticipantIds: fallbackAgentIds,
      connectedAgents: agentsState.agents,
    });
    if (!target) {
      setQuestionError(t("That agent is offline — wait for it to come back and try again."));
      return;
    }

    setIsAnsweringQuestion(true);
    setQuestionError(null);
    try {
      await permissionCommandSender.sendAnswerQuestion({
        targetActorId: target.actorId,
        sessionId: sessionId ?? "",
        requestId: question.id,
        answers,
        reject,
      });
      controller?.resolvePendingQuestion(question.id);
      selectionTick();
    } catch (err) {
      setQuestionError(commandErrorMessage(err, t("Couldn't send the answer."), t));
    } finally {
      setIsAnsweringQuestion(false);
    }
  };

  if (redirectHref !== null) {
    return <Redirect href={redirectHref} />;
  }

  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: t("Session detail") }} />
      {detailState.status === "loading" ? (
        <View style={styles.cardContainer}>
          <AppCard elevated style={styles.card}>
            <View style={styles.loadingRow}>
              <ActivityIndicator color={colors.faint} />
              <Text style={styles.cardTitle}>{t("Loading session")}</Text>
            </View>
            <Text style={styles.body}>{t("Preparing this session's detail shell.")}</Text>
          </AppCard>
        </View>
      ) : null}

      {detailState.status === "error" && !canRenderSessionDetail(detailState) ? (
        <View style={styles.cardContainer}>
          <AppCard elevated style={styles.card}>
            <Text style={styles.cardTitle}>{t("Couldn't open session")}</Text>
            <Text style={styles.body}>{detailState.errorMessage}</Text>
            <PrimaryButton
              fullWidth={false}
              label={t("Back to sessions")}
              onPress={handleBackToList}
            />
          </AppCard>
        </View>
      ) : null}

      {detailState.status === "not-found" ? (
        <View style={styles.cardContainer}>
          <AppCard elevated style={styles.card}>
            <Text style={styles.cardTitle}>{t("Session not found")}</Text>
            <Text style={styles.body}>
              {t("This session may have been deleted, or you don't currently have access to it.")}
            </Text>
            <PrimaryButton
              fullWidth={false}
              label={t("Back to sessions")}
              onPress={handleBackToList}
            />
          </AppCard>
        </View>
      ) : null}

      {canRenderSessionDetail(shownState) ? (
        <SessionDetailScreen
          focusMessageId={focusMessageId}
          onAskAgain={({ content, replyToMessageId, agentId }) => {
            if (sessionId) noteLocalPrompt(sessionId);
            void controller?.sendMessage({
              content,
              mentionActorIds: [agentId],
              replyToMessageId,
            });
          }}
          onForwardText={setForwardText}
          onPasteImage={(data) => {
            if (!sessionId || !currentTeam?.id) return;
            const teamId = currentTeam.id;
            impactLight();
            void uploadPastedImage({
              getAccessToken: cloudAccessToken(cloudAuth),
              teamId,
              sessionId,
              data,
            })
              .then((uploaded) => appendPendingAttachment(teamId, sessionId, uploaded))
              .catch((err) => {
                showToast(
                  "error",
                  err instanceof Error ? err.message : t("Couldn't upload the file."),
                );
              });
          }}
          onDeleteMessages={(messageIds) => {
            const run = async () => {
              const api = createConfiguredSessionsApi(cloudAuth);
              let failed = 0;
              for (const id of messageIds) {
                try {
                  await api.deleteMessage(id);
                } catch {
                  failed += 1;
                }
              }
              if (failed > 0) {
                showToast("error", t("Couldn't delete message"));
              } else {
                successTone();
                showToast("success", t("Message deleted"));
              }
              void controller?.load({ preserveExisting: true });
            };
            Alert.alert(
              t("Delete {{value}} messages?", { value: messageIds.length }),
              t("The message is removed for everyone in this session."),
              [
                { text: t("Delete"), style: "destructive", onPress: () => void run() },
                { text: t("Cancel"), style: "cancel" },
              ],
            );
          }}
          agentChips={agentChips}
          composerText={detailState.composerText}
          connectionState={detailState.connectionState}
          headerAvatars={headerAvatars}
          isSending={detailState.isSending}
          isRefreshing={detailState.isRefreshing}
          isAnsweringQuestion={isAnsweringQuestion}
          mentionPool={mentionPool}
          pendingQuestion={pendingQuestion}
          questionErrorMessage={questionError}
          onAnswerQuestion={(question, answers) => {
            void handleQuestionResponse(question, answers, false);
          }}
          onSkipQuestion={(question) => {
            void handleQuestionResponse(question, [], true);
          }}
          traceEventsByTurnId={traceEventsByTurnId}
          onRequestTurnHistory={(turnId, agentId) => {
            void requestTurnHistory(turnId, agentId);
          }}
          onAttach={() => {
            router.push(`/(app)/attach?sessionId=${sessionId}`);
          }}
          onAgentInterrupt={(agentId) => {
            void handleAgentInterrupt(agentId);
          }}
          onAgentRemove={handleAgentRemove}
          feedbackByMessageId={feedbackByMessageId}
          onFeedback={(messageId, kind) => {
            void handleFeedback(messageId, kind);
          }}
          onGrantPermission={(requestId, message) => {
            void handlePermissionResponse(requestId, message, true);
          }}
          onDenyPermission={(requestId, message) => {
            void handlePermissionResponse(requestId, message, false);
          }}
          resolvedPermissionsByRequestId={resolvedPermissions}
          onBack={handleBackToList}
          onChangeComposerText={(value) => {
            controller?.setComposerText(value);
            if (sessionId) {
              if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
              draftSaveTimer.current = setTimeout(() => {
                void saveComposerDraft(sessionId, value);
              }, 250);
            }
          }}
          onChangeRuntimeModel={
            runtimeInfo ? () => setIsModelPromptOpen(true) : undefined
          }
          onClearReply={() => controller?.setReplyTarget(null)}
          onDeleteMessage={async (messageId) => {
            try {
              await createConfiguredSessionsApi(cloudAuth).deleteMessage(messageId);
              successTone();
              showToast("success", t("Message deleted"));
              void controller?.load();
            } catch (err) {
              showToast(
                "error",
                err instanceof Error ? err.message : t("Couldn't delete message"),
              );
            }
          }}
          onEditMessage={(messageId, currentContent) => {
            setEditingMessage({ messageId, content: currentContent });
          }}
          onLoadOlder={() => {
            void controller?.loadOlderMessages();
          }}
          onOpenMembers={() => {
            router.push(`/(app)/session-members?sessionId=${sessionId}`);
          }}
          onReconnect={() => {
            void controller?.load();
          }}
          onRefresh={() => {
            void controller?.load({ preserveExisting: true });
          }}
          onReplyToMessage={(messageId) => {
            selectionTick();
            const target = detailState.messages.find((m) => m.messageId === messageId);
            if (target) {
              controller?.setReplyTarget({
                messageId: target.messageId,
                content: target.content,
              });
            }
          }}
          onRetryFailed={(messageId) => {
            const handle = outboxRef.current;
            if (!handle) return;
            recentMessageIdsRef.current.add(messageId);
            void handle.sender.retry(messageId).then(() => {
              void syncOutboxFromDao(
                handle.dao,
                Array.from(recentMessageIdsRef.current),
              );
            });
          }}
          onSend={() => {
            impactLight();
            // A keystroke's debounced save still pending would land after
            // this clear and bring the sent text back as a draft.
            if (draftSaveTimer.current) {
              clearTimeout(draftSaveTimer.current);
              draftSaveTimer.current = null;
            }
            if (sessionId) {
              void saveComposerDraft(sessionId, "");
            }
            // Our own turn never produces an inbox ping (FC excludes the
            // sender), so tell the list's activity dot directly.
            if (sessionId) noteLocalPrompt(sessionId);
            void controller?.sendMessage();
          }}
          onShare={
            sessionId
              ? async () => {
                  const session = detailState.session;
                  const title = session?.title?.trim() ?? t("TeamClu session");
                  const url = `teamclu://session/${sessionId}`;
                  try {
                    await Share.share({ message: `${title}\n${url}`, url });
                  } catch {
                    // user cancelled or platform refused
                  }
                }
              : undefined
          }
          autoApprove={autoApprove}
          onToggleAutoApprove={
            sessionId
              ? () => {
                  const next = !autoApprove;
                  setAutoApprove(next);
                  selectionTick();
                  void AsyncStorage.setItem(autoApproveStorageKey(sessionId), next ? "1" : "0");
                  showToast(
                    "success",
                    next ? t("Auto-approving permissions in this session") : t("Permissions need your approval again"),
                  );
                }
              : undefined
          }
          isMuted={isMuted}
          onToggleMute={
            sessionId
              ? async () => {
                  const next = !isMuted;
                  setIsMuted(next);
                  selectionTick();
                  try {
                    await createSessionMutesApi({
                      getAccessToken: cloudAccessToken(cloudAuth),
                    }).setMuted(sessionId, next);
                    showToast("success", next ? t("Muted") : t("Unmuted"));
                  } catch (err) {
                    setIsMuted(!next);
                    showToast(
                      "error",
                      err instanceof Error ? err.message : t("Couldn't toggle mute"),
                    );
                  }
                }
              : undefined
          }
          ownActorId={state.currentMemberActorId ?? undefined}
          replyTarget={detailState.replyTarget}
          runtimeInfo={runtimeInfo}
          senderAvatars={senderAvatars}
          senderAvatarGlyphs={senderAvatarGlyphs}
          senderNames={senderNames}
          sendErrorMessage={detailState.sendErrorMessage}
          slashCommands={dynamicSlashCommands}
          state={shownState}
          streamingAgentIds={streamingAgentIds}
        />
      ) : null}

      <SheetModal onRequestClose={() => setForwardText(null)} visible={forwardText !== null}>
        <ForwardTargetSheet
          isLoading={forwardTargets === null}
          onCancel={() => setForwardText(null)}
          onSelect={(target) => {
            const text = forwardText;
            setForwardText(null);
            if (!text || !controller) return;
            void controller
              .forwardText(target.sessionId, text)
              .then(() => {
                successTone();
                showToast("success", t("Forwarded to “{{value}}”", { value: target.title.trim() || t("Untitled session") }));
              })
              .catch((err) => {
                showToast("error", err instanceof Error ? err.message : t("Couldn't forward"));
              });
          }}
          sessions={forwardTargets}
        />
      </SheetModal>

      <SheetModal
        onRequestClose={() => setIsModelPromptOpen(false)}
        visible={isModelPromptOpen && runtimeInfo !== null}
      >
        {runtimeInfo ? (
          <ModelPickerSheet
            agentName={
              teamActors.find((actor) => actor.actorId === runtimeInfo.agentId)
                ?.displayName ?? t("Agent")
            }
            currentModel={runtimeInfo.currentModel}
            models={
              runtimeInfoByAgentId.get(runtimeInfo.agentId ?? "")
                ?.availableModels ?? []
            }
            onCancel={() => setIsModelPromptOpen(false)}
            onSelect={(modelId) => {
              setIsModelPromptOpen(false);
              const targetActorId = runtimeInfo.agentId;
              const requesterActorId = state.currentMemberActorId;
              if (!targetActorId || !teamMqtt || !currentTeam?.id || !requesterActorId) {
                showToast("error", t("This agent's runtime isn't online."));
                return;
              }
              void createRuntimeRpcClient({
                mqtt: teamMqtt,
                teamId: currentTeam.id,
                requesterActorId,
              })
                .setModel({
                  targetActorId,
                  runtimeId: runtimeInfo.runtimeId,
                  modelId,
                })
                .then(() => {
                  // The daemon republishes the retained runtime state, so the
                  // derived `runtimeInfo` picks the new model up on its own.
                  showToast("success", t("Model set to {{value}}", { value: modelId }));
                })
                .catch((err) => {
                  showToast(
                    "error",
                    err instanceof Error ? err.message : t("Couldn't set model"),
                  );
                });
            }}
          />
        ) : null}
      </SheetModal>

      <TextPromptModal
        confirmLabel={t("Save")}
        initialValue={editingMessage?.content ?? ""}
        isVisible={editingMessage !== null}
        onCancel={() => setEditingMessage(null)}
        onSubmit={async (next) => {
          const trimmed = next.trim();
          const target = editingMessage;
          setEditingMessage(null);
          if (!target || !trimmed || trimmed === target.content.trim()) return;
          try {
            await createConfiguredSessionsApi(cloudAuth).updateMessageContent(
              target.messageId,
              trimmed,
            );
            void controller?.load();
          } catch (err) {
            showToast(
              "error",
              err instanceof Error ? err.message : t("Couldn't edit message"),
            );
          }
        }}
        title={t("Edit message")}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    color: colors.ink2,
    ...typography.secondaryBody,
  },
  card: {
    gap: spacing.md,
  },
  cardContainer: {
    padding: spacing.xxl,
  },
  cardTitle: {
    color: colors.foreground,
    ...typography.cardTitle,
  },
  loadingRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: spacing.sm,
  },
  screen: {
    backgroundColor: colors.background,
    flex: 1,
  },
});
