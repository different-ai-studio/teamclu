import { Ionicons } from "@expo/vector-icons";
import { Redirect, useFocusEffect, useRouter } from "expo-router";
import { AppState, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { rememberOpeningSession } from "../../../../src/features/sessions/opening-session";
import { prefetchSessionMessages } from "../../../../src/features/sessions/session-detail-cache";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { routeToHref, useConnectedAgentsStore, useOnboarding, useTeamMqtt } from "../../../_layout";
import { createActorsApi } from "../../../../src/features/actors/actor-api";
import { cloudAccessToken } from "../../../../src/lib/cloud-api/client";
import {
  loadPinnedSessions,
  subscribePinnedSessions,
  togglePinnedSession,
} from "../../../../src/features/sessions/pinned-sessions";
import { successTone, selectionTick } from "../../../../src/lib/haptics";
import { createConfiguredSessionsApi } from "../../../../src/features/sessions/api-provider";
import { createSessionMutesApi } from "../../../../src/features/sessions/session-mutes";
import { t } from "../../../../src/lib/i18n";
import { showToast } from "../../../../src/ui/Toast";
import { createSessionsCache } from "../../../../src/features/sessions/session-cache";
import { sessionIdsMatchingMessages } from "../../../../src/features/sessions/message-actions";
import { loadSearchableMessages } from "../../../../src/lib/db/local-cache";
import { openCacheDb } from "../../../../src/lib/db/cache-db";
import { createSessionsController } from "../../../../src/features/sessions/session-controller";
import { inboxTopic, parseInboxPing } from "../../../../src/features/sessions/inbox";
import type { SessionLiveActivity } from "../../../../src/features/sessions/live-activity";
import {
  createLiveActivityStore,
  setActiveLiveActivityStore,
  type LiveActivityStore,
} from "../../../../src/features/sessions/live-activity-store";
import { buildSessionRuntimeMaps } from "../../../../src/features/sessions/session-row-runtime";
import type { ConnectedAgentsStoreState } from "../../../../src/features/actors/connected-agents-store";
import { SessionsListScreen } from "../../../../src/features/sessions/screens/SessionsListScreen";
import { HomeComposerBar } from "../../../../src/features/sessions/components/HomeComposerBar";
import type { ComposerAgent } from "../../../../src/features/sessions/components/ComposerAgentButton";
import { DefaultAgentPickerSheet } from "../../../../src/features/sessions/components/DefaultAgentPickerSheet";
import { ZeroAgentReminderSheet } from "../../../../src/features/sessions/screens/ZeroAgentReminderSheet";
import {
  hasShownZeroAgentReminder,
  markZeroAgentReminderShown,
} from "../../../../src/features/sessions/zero-agent-reminder-store";
import {
  NavDrawer,
  NavSidebar,
  type NavDestination,
  type NavSection,
} from "../../../../src/features/navigation/NavDrawer";
import { SplitDetailPlaceholder } from "../../../../src/features/navigation/SplitDetailPlaceholder";
import {
  clearSplitSession,
  getSplitSelectionSnapshot,
  loadLastSplitSessionId,
  pickRestoredSessionId,
  selectSplitSession,
  subscribeSplitSelection,
} from "../../../../src/features/navigation/split-layout-store";
import {
  splitDetailPaneWidth,
  splitLayoutMode,
  splitListColumnWidth,
  splitSidebarWidth,
} from "../../../../src/ui/layout-metrics";
import { PaneWidthProvider } from "../../../../src/ui/pane-width";
import { colors } from "../../../../src/ui/theme";
import { SessionDetailPane } from "./[sessionId]";
import { ActorsListPane } from "../actors";
import { IdeasListPane } from "../ideas";
import { ActorDetailPane } from "../../actor-detail";
import { IdeaDetailPane } from "../../idea-detail";
import { TeamAppsPane } from "../../team-apps";
import { TeamAppDetailPane } from "../../team-app-detail";
import { TeamResourcesPane } from "../../team-resources";
import { TeamResourceDetailPane } from "../../team-resource-detail";
import { DocumentsPane } from "../../documents";
import { DocumentPreviewPane } from "../../document-preview";
import { ShortcutsBrowsePane } from "../../shortcuts-browse";
import { ShortcutWebScreen } from "../../../../src/features/shortcuts/ShortcutWebScreen";
import type { TeamResourceDetailItem } from "../../../../src/features/actors/screens/TeamResourceDetailScreen";
import { useAppsFeatureEnabled } from "../../../../src/features/apps/use-apps-feature";
import {
  createConfiguredTeamAppsApi,
  createTeamAppsApi,
} from "../../../../src/features/apps/team-apps-api";
import { recallTeamApp, rememberTeamApps } from "../../../../src/features/apps/team-apps-memory";
import { teamAppOpenableUrl, type TeamApp } from "../../../../src/features/apps/team-app-types";
import type { SessionAvatarActor } from "../../../../src/features/sessions/components/SessionAvatar";
import { createIdeasApi } from "../../../../src/features/ideas/idea-api";
import {
  hasAppSessions,
  ideaIdsMissingTitle,
  mergeNames,
  sessionContext,
  type SessionContext,
} from "../../../../src/features/sessions/session-context-names";
import { cloudAuth } from "../../../../src/lib/auth/cloud-auth";
import { SheetModal } from "../../../../src/ui/SheetModal";

/** Stable no-op store so `useSyncExternalStore` can run before MQTT connects. */
const noopSubscribe = () => () => {};
const EMPTY_ACTIVITY: ReadonlyMap<string, SessionLiveActivity> = new Map();
const emptyActivity = () => EMPTY_ACTIVITY;
const EMPTY_AGENTS_STATE: ConnectedAgentsStoreState = {
  agents: [],
  presenceByAgentId: new Map(),
  isLoading: false,
  errorMessage: null,
};
const emptyAgentsState = () => EMPTY_AGENTS_STATE;

/**
 * App names and idea titles for the rows' third line, per team, kept for the
 * life of the process so a refresh or a tab switch doesn't blank them.
 */
type ContextNames = {
  apps: ReadonlyMap<string, string>;
  ideas: ReadonlyMap<string, string>;
};
const EMPTY_NAMES: ContextNames = { apps: new Map(), ideas: new Map() };
const contextNamesByTeam = new Map<string, ContextNames>();

type SplitSectionDetail =
  | { kind: "actor"; actorId: string }
  | { kind: "idea"; ideaId: string }
  | { kind: "app"; appId: string }
  | { kind: "resource"; item: TeamResourceDetailItem; actorId: string | null }
  | { kind: "document"; path: string; name: string }
  | { kind: "link"; url: string; title: string };

export default function SessionsIndexRoute() {
  const router = useRouter();
  const { width: windowWidth } = useWindowDimensions();
  const layoutMode = splitLayoutMode(windowWidth);
  const usesSplitLayout = layoutMode !== "compact";
  const sidebarWidth = layoutMode === "threeColumn" ? splitSidebarWidth(windowWidth) : 0;
  const listWidth = usesSplitLayout ? splitListColumnWidth(windowWidth) : windowWidth;
  const detailWidth = splitDetailPaneWidth(windowWidth);
  const [activeSection, setActiveSection] = useState<NavSection>("sessions");
  const [splitDetail, setSplitDetail] = useState<SplitSectionDetail | null>(null);

  const { state } = useOnboarding();
  const href = routeToHref(state.route);
  const controllerRef = useRef<ReturnType<typeof createSessionsController> | null>(null);
  const teamIdRef = useRef<string | null>(null);
  const activeTeamId = state.currentTeam?.id ?? "";
  const appsEnabled = useAppsFeatureEnabled();
  const splitSelection = useSyncExternalStore(
    subscribeSplitSelection,
    getSplitSelectionSnapshot,
    getSplitSelectionSnapshot,
  );
  const activeSplitSessionId =
    splitSelection.teamId === activeTeamId ? splitSelection.sessionId : null;
  const activeSplitFocusMessageId =
    splitSelection.teamId === activeTeamId ? splitSelection.focusMessageId ?? undefined : undefined;

  if (controllerRef.current === null || teamIdRef.current !== activeTeamId) {
    controllerRef.current = createSessionsController(
      createConfiguredSessionsApi(cloudAuth),
      activeTeamId,
      state.currentMemberActorId,
      createSessionsCache(),
    );
    teamIdRef.current = activeTeamId;
  }

  const controller = controllerRef.current;
  const listState = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  useEffect(() => {
    if (!activeTeamId) {
      return;
    }

    void controller.load();
  }, [activeTeamId, controller]);

  useFocusEffect(
    useCallback(() => {
      if (!activeTeamId) return;
      void controller.refresh({ quiet: true });
    }, [activeTeamId, controller]),
  );

  const [pinnedSessionIds, setPinnedSessionIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [hasAgents, setHasAgents] = useState(true);
  const [actorsById, setActorsById] = useState<ReadonlyMap<string, SessionAvatarActor>>(
    new Map(),
  );
  const [zeroAgentSheetOpen, setZeroAgentSheetOpen] = useState(false);
  // The muted bell on each row — iOS reads the same list for its row icon.
  const [mutedSessionIds, setMutedSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  useFocusEffect(
    useCallback(() => {
      if (!activeTeamId) return;
      let cancelled = false;
      void createSessionMutesApi({ getAccessToken: cloudAccessToken(cloudAuth) })
        .listMuted()
        .then((ids) => {
          if (!cancelled) setMutedSessionIds(ids);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [activeTeamId]),
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const zeroAgentCheckedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!activeTeamId) return;
    let cancelled = false;
    void createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
      .listActors(activeTeamId)
      .then((rows) => {
        if (cancelled) return;
        setHasAgents(rows.some((row) => row.actorType === "agent"));
        const directory = new Map<string, SessionAvatarActor>();
        for (const row of rows) {
          directory.set(row.actorId, {
            displayName: row.displayName,
            isAgent: row.actorType === "agent",
            avatarUrl: row.avatarUrl,
          });
        }
        setActorsById(directory);
      })
      .catch(() => {
        // Keep optimistic-true so we don't flash the empty-agents banner on transient errors.
      });
    return () => {
      cancelled = true;
    };
  }, [activeTeamId]);
  useEffect(() => {
    let cancelled = false;
    void loadPinnedSessions().then((set) => {
      if (!cancelled) setPinnedSessionIds(set);
    });
    const unsubscribe = subscribePinnedSessions((next) => {
      if (!cancelled) setPinnedSessionIds(next);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // Show the zero-agent reminder sheet at most once per team. iOS uses
  // SwiftData for "have I shown this?"; here it lives in AsyncStorage.
  useEffect(() => {
    if (!activeTeamId || hasAgents) return;
    if (zeroAgentCheckedRef.current === activeTeamId) return;
    zeroAgentCheckedRef.current = activeTeamId;
    let cancelled = false;
    void hasShownZeroAgentReminder(activeTeamId).then((shown) => {
      if (cancelled || shown) return;
      setZeroAgentSheetOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTeamId, hasAgents]);

  const dismissZeroAgentSheet = useCallback(() => {
    setZeroAgentSheetOpen(false);
    if (activeTeamId) {
      void markZeroAgentReminderShown(activeTeamId);
    }
  }, [activeTeamId]);

  // Every hook sits above the redirects below: they used to follow them,
  // so the hook count changed between renders whenever the route flipped.
  // `useTeamMqtt` hands out the shared client the sessions stream uses.
  const teamMqtt = useTeamMqtt();

  // "Agent working / waiting for you" dots (iOS #1567), from each hot session's
  // live stream. One store per team; the detail screen reports local prompts.
  const [liveActivity, setLiveActivity] = useState<LiveActivityStore | null>(null);
  useEffect(() => {
    if (!teamMqtt || !activeTeamId) return;
    const store = createLiveActivityStore({ mqtt: teamMqtt, teamId: activeTeamId });
    setActiveLiveActivityStore(store);
    setLiveActivity(store);
    const sweep = setInterval(() => store.sweep(), 20_000);
    return () => {
      clearInterval(sweep);
      setActiveLiveActivityStore(null);
      store.dispose();
      setLiveActivity(null);
    };
  }, [teamMqtt, activeTeamId]);
  const activityBySessionId = useSyncExternalStore(
    liveActivity?.subscribe ?? noopSubscribe,
    liveActivity?.litSessions ?? emptyActivity,
    liveActivity?.litSessions ?? emptyActivity,
  );
  // Cold start: listen to the most recently active sessions (iOS seeds the same way).
  const seededRef = useRef<LiveActivityStore | null>(null);
  useEffect(() => {
    if (!liveActivity || seededRef.current === liveActivity || listState.sessions.length === 0) return;
    seededRef.current = liveActivity;
    const recent = [...listState.sessions]
      .sort((a, b) => (b.lastMessageAt || b.createdAt).localeCompare(a.lastMessageAt || a.createdAt))
      .slice(0, 8)
      .map((session) => session.sessionId);
    liveActivity.seed(recent);
  }, [liveActivity, listState.sessions]);

  // Unread dots: FC pings `inbox/<auth user id>` when a session gets a message
  // (iOS #1555). Without this the list only learned about new messages when
  // it was refreshed by hand or regained focus.
  useEffect(() => {
    if (!teamMqtt || !activeTeamId) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    void cloudAuth.auth.getSession().then(({ data }) => {
      if (cancelled) return;
      const topic = inboxTopic(data.session?.user?.id ?? "");
      if (!topic) return;
      unsubscribe = teamMqtt.subscribe(topic, (payload) => {
        const pingedSessionId = parseInboxPing(payload, activeTeamId);
        if (!pingedSessionId) return;
        liveActivity?.noteActivity(pingedSessionId);
        // A burst of messages is one refresh, not one per message.
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void controllerRef.current?.refresh({ quiet: true });
        }, 400);
      });
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [teamMqtt, activeTeamId, liveActivity]);

  // Inbox pings are fire-and-forget on a non-retained topic: any that landed
  // while the socket was down, or while iOS had the app frozen, are gone. So a
  // reconnect (the disconnected → connected edge, not the replay on
  // registration) and a return to the foreground each refetch the list.
  useEffect(() => {
    if (!activeTeamId) return;
    const refresh = () => void controllerRef.current?.refresh({ quiet: true });
    let wasDown = false;
    let replaying = true;
    const unsubscribeState = teamMqtt?.onConnectionState((connection) => {
      if (connection === "connected") {
        if (wasDown && !replaying) refresh();
        wasDown = false;
      } else {
        wasDown = true;
      }
    });
    replaying = false;
    const appStateSubscription = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    return () => {
      unsubscribeState?.();
      appStateSubscription.remove();
    };
  }, [teamMqtt, activeTeamId]);

  // Third line of each row: the session's app, else its idea (iOS #1597).
  // Only reaches the network for what the cache can't answer — the apps list
  // when any session has an app, the ideas list when an idea has no title.
  const [contextNames, setContextNames] = useState<ContextNames>(
    () => contextNamesByTeam.get(activeTeamId) ?? EMPTY_NAMES,
  );
  useEffect(() => {
    setContextNames(contextNamesByTeam.get(activeTeamId) ?? EMPTY_NAMES);
  }, [activeTeamId]);
  useEffect(() => {
    if (!activeTeamId || listState.sessions.length === 0) return;
    let cancelled = false;
    const getAccessToken = cloudAccessToken(cloudAuth);
    const update = (patch: (prev: ContextNames) => ContextNames) => {
      if (cancelled) return;
      const prev = contextNamesByTeam.get(activeTeamId) ?? EMPTY_NAMES;
      const next = patch(prev);
      if (next === prev) return;
      contextNamesByTeam.set(activeTeamId, next);
      setContextNames(next);
    };
    if (appsEnabled && hasAppSessions(listState.sessions)) {
      void createTeamAppsApi({ getAccessToken })
        .listApps(activeTeamId)
        .then((apps) => {
          update((prev) => {
            const apps2 = mergeNames(prev.apps, apps.map((app) => [app.id, app.name] as const));
            return apps2 === prev.apps ? prev : { ...prev, apps: apps2 };
          });
        })
        .catch(() => {});
    }
    const known = contextNamesByTeam.get(activeTeamId) ?? EMPTY_NAMES;
    if (ideaIdsMissingTitle(listState.sessions, known.ideas).size > 0) {
      void createIdeasApi({ getAccessToken })
        .listIdeas(activeTeamId, { includeArchived: true })
        .then((ideas) => {
          update((prev) => {
            const ideas2 = mergeNames(
              prev.ideas,
              ideas.map((idea) => [idea.ideaId, idea.title] as const),
            );
            return ideas2 === prev.ideas ? prev : { ...prev, ideas: ideas2 };
          });
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [activeTeamId, appsEnabled, listState.sessions]);
  const contextBySessionId = useMemo(() => {
    const map = new Map<string, SessionContext>();
    for (const session of listState.sessions) {
      const context = sessionContext(session, contextNames.apps, contextNames.ideas);
      if (context) map.set(session.sessionId, context);
    }
    return map;
  }, [listState.sessions, contextNames]);

  // A row's "Open" button: the app's own page in the in-app browser, read
  // afresh because deploy state is what may have moved on. An app with no
  // address yet opens its detail page, which says why.
  const openSessionApp = useCallback(
    async (appId: string) => {
      let app: TeamApp | null = null;
      try {
        app = await createConfiguredTeamAppsApi(cloudAuth).getApp(appId);
        rememberTeamApps([app]);
      } catch {
        app = recallTeamApp(appId);
      }
      const url = app ? teamAppOpenableUrl(app) : null;
      if (app && url) {
        router.push({ pathname: "/(app)/shortcut-web", params: { url, title: app.name } });
      } else {
        router.push({ pathname: "/(app)/team-app-detail", params: { appId } });
      }
    },
    [router],
  );

  // Badge dot, status label and workspace name come off the live runtime, the
  // same three facts iOS reads from its per-session AgentAttachment.
  const agentsStore = useConnectedAgentsStore();
  const agentsState = useSyncExternalStore(
    agentsStore?.subscribe ?? noopSubscribe,
    agentsStore?.getState ?? emptyAgentsState,
    agentsStore?.getState ?? emptyAgentsState,
  );

  // The composer bar's placeholder names the viewer's default agent, as iOS.
  // A hint only: a failed lookup just says "Message".
  // Re-read on focus: an actor's page or a voice take's agent pick may have
  // just changed it, and the bar shows it as an avatar now.
  const [defaultAgentId, setDefaultAgentId] = useState<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!activeTeamId) return;
      let cancelled = false;
      void createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
        .getEffectiveDefaultAgent(activeTeamId)
        .then((id) => {
          if (!cancelled) setDefaultAgentId(id);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [activeTeamId]),
  );
  const defaultAgentName =
    agentsState.agents.find((agent) => agent.agentId === defaultAgentId)?.displayName ?? null;

  // The bar's round button: the default agent, and the picker it opens.
  const composerAgents: ComposerAgent[] = useMemo(
    () =>
      agentsState.agents.map((agent) => ({
        actorId: agent.agentId,
        displayName: agent.displayName,
        avatarUrl: actorsById.get(agent.agentId)?.avatarUrl ?? null,
      })),
    [actorsById, agentsState.agents],
  );
  const defaultComposerAgent =
    composerAgents.find((agent) => agent.actorId === defaultAgentId) ?? null;
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  // Optimistic: the tick, the close and the new face happen at once; the
  // write runs behind it and puts the old default back if it fails.
  const pickDefaultAgent = useCallback(
    (agentId: string) => {
      setAgentPickerOpen(false);
      if (!activeTeamId || agentId === defaultAgentId) return;
      selectionTick();
      const previous = defaultAgentId;
      setDefaultAgentId(agentId);
      void createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
        .setMemberDefaultAgent(activeTeamId, agentId)
        .catch((err: unknown) => {
          setDefaultAgentId(previous);
          showToast("error", err instanceof Error ? err.message : t("Couldn't set the default agent."));
        });
    },
    [activeTeamId, defaultAgentId, t],
  );

  const searchMessageContent = useCallback(
    async (query: string) => {
      const rows = await loadSearchableMessages(await openCacheDb(), activeTeamId);
      return sessionIdsMatchingMessages(rows, query);
    },
    [activeTeamId],
  );

  // Restore the last open session when entering split layout (mirrors iOS
  // `SessionsHome.restoreDetailIfNeeded`).
  const restoredTeamRef = useRef<string | null>(null);
  useEffect(() => {
    if (!usesSplitLayout || !activeTeamId) return;
    if (activeSplitSessionId) {
      restoredTeamRef.current = activeTeamId;
      return;
    }
    if (restoredTeamRef.current === activeTeamId || listState.sessions.length === 0) return;
    restoredTeamRef.current = activeTeamId;
    let cancelled = false;
    void loadLastSplitSessionId(activeTeamId).then((stored) => {
      if (cancelled) return;
      const picked = pickRestoredSessionId(listState.sessions, stored);
      if (!picked) return;
      const summary = listState.sessions.find((session) => session.sessionId === picked);
      if (summary) rememberOpeningSession(summary);
      prefetchSessionMessages(picked);
      selectSplitSession(activeTeamId, picked);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSplitSessionId, activeTeamId, listState.sessions, usesSplitLayout]);

  // If the team genuinely has no sessions left (e.g. after archiving the last
  // one), drop any stale split selection so the detail column shows the
  // placeholder. We avoid clearing a newly opened session (from New Session,
  // Voice Capture, or a push) before the list refresh catches up.
  useEffect(() => {
    if (!usesSplitLayout || !activeTeamId || !activeSplitSessionId) return;
    if (listState.status === "empty" && listState.sessions.length === 0) {
      clearSplitSession(activeTeamId);
    }
  }, [activeSplitSessionId, activeTeamId, listState.sessions.length, listState.status, usesSplitLayout]);

  // Reset non-session section state when switching teams or leaving split layout.
  useEffect(() => {
    setActiveSection("sessions");
    setSplitDetail(null);
  }, [activeTeamId]);

  // If a deep link, push notification, or detail-route handoff selects a
  // session while another section is open in split layout, bring Sessions to
  // the front so the chat is visible immediately.
  const prevSplitSessionRef = useRef<string | null>(activeSplitSessionId);
  useEffect(() => {
    const prev = prevSplitSessionRef.current;
    prevSplitSessionRef.current = activeSplitSessionId;
    if (usesSplitLayout && activeSplitSessionId && activeSplitSessionId !== prev) {
      setActiveSection("sessions");
      setSplitDetail(null);
    }
  }, [activeSplitSessionId, usesSplitLayout]);

  // Folding / rotating from split back to portrait carries the open session
  // onto the phone stack (mirrors iOS `onChange(of: usesSplitLayout)`).
  const wasSplitRef = useRef(usesSplitLayout);
  useEffect(() => {
    const wasSplit = wasSplitRef.current;
    wasSplitRef.current = usesSplitLayout;
    if (!wasSplit || usesSplitLayout) return;
    const prevSection = activeSection;
    setActiveSection("sessions");
    setSplitDetail(null);
    if (prevSection === "sessions" && activeSplitSessionId) {
      const summary = listState.sessions.find((session) => session.sessionId === activeSplitSessionId);
      if (summary) rememberOpeningSession(summary);
      prefetchSessionMessages(activeSplitSessionId);
      router.push(`/(app)/sessions/${activeSplitSessionId}`);
    }
  }, [activeSection, activeSplitSessionId, listState.sessions, router, usesSplitLayout]);

  const openSplitSession = useCallback(
    (sessionId: string) => {
      const summary = listState.sessions.find((session) => session.sessionId === sessionId);
      if (summary) rememberOpeningSession(summary);
      prefetchSessionMessages(sessionId);
      setActiveSection("sessions");
      setSplitDetail(null);
      if (usesSplitLayout) {
        selectSplitSession(activeTeamId, sessionId);
        return;
      }
      router.push(`/(app)/sessions/${sessionId}`);
    },
    [activeTeamId, listState.sessions, router, usesSplitLayout],
  );

  const selectSessionsSection = useCallback(() => {
    setActiveSection("sessions");
    setSplitDetail(null);
  }, []);

  const navigateFromSidebar = useCallback(
    (destination: NavDestination) => {
      if (usesSplitLayout) {
        if (destination !== activeSection) {
          setActiveSection(destination);
          setSplitDetail(null);
        }
        return;
      }
      switch (destination) {
        case "actors":
          router.push("/(app)/(tabs)/actors");
          return;
        case "ideas":
          router.push("/(app)/(tabs)/ideas");
          return;
        case "apps":
          router.push("/(app)/team-apps");
          return;
        case "documents":
          router.push("/(app)/documents");
          return;
        case "shortcuts":
          router.push("/(app)/shortcuts-browse");
          return;
        case "skills":
        case "mcp":
        case "env":
          router.push({ pathname: "/(app)/team-resources", params: { kind: destination } });
          return;
      }
    },
    [activeSection, router, usesSplitLayout],
  );

  if (state.route !== "ready") {
    return <Redirect href={href ?? "/"} />;
  }

  // Rebuilt only when sessions or agent presence change, not on every render
  // of this screen (the rows compare what they show of it).
  const { runtimeBySessionId } = useMemo(
    () =>
      buildSessionRuntimeMaps({
        sessions: listState.sessions,
        presenceByAgentId: agentsState.presenceByAgentId,
        agentActorIds: new Set(agentsState.agents.map((agent) => agent.agentId)),
      }),
    [listState.sessions, agentsState.presenceByAgentId, agentsState.agents],
  );

  if (state.currentTeam === null) {
    return <Redirect href="/" />;
  }

  const sessionsColumn = (
    <View style={styles.columnStack}>
      <SessionsListScreen
        searchMessageContent={searchMessageContent}
        actorsById={actorsById}
        currentActorId={state.currentMemberActorId ?? null}
        onOpenApp={appsEnabled ? (appId) => void openSessionApp(appId) : undefined}
        runtimeBySessionId={runtimeBySessionId}
        contextBySessionId={contextBySessionId}
        hasAgents={hasAgents}
        onInviteAgent={() => router.push("/(app)/invite")}
        onArchiveBatch={async (sessionIds) => {
          const now = new Date().toISOString();
          const api = createConfiguredSessionsApi(cloudAuth);
          for (const id of sessionIds) {
            try {
              await api.setSessionArchived(id, now);
            } catch {
              // continue
            }
          }
          successTone();
          await controller.refresh();
          if (usesSplitLayout && activeSplitSessionId && sessionIds.includes(activeSplitSessionId)) {
            const next = controller.getState().sessions.find(
              (session) => !sessionIds.includes(session.sessionId),
            );
            if (next) {
              rememberOpeningSession(next);
              prefetchSessionMessages(next.sessionId);
              selectSplitSession(activeTeamId, next.sessionId);
            } else {
              clearSplitSession(activeTeamId);
            }
          }
        }}
        onLoad={() => {
          void controller.load();
        }}
        onMarkBatchRead={async (sessionIds) => {
          selectionTick();
          const actorId = state.currentMemberActorId;
          if (!actorId) return;
          const api = createConfiguredSessionsApi(cloudAuth);
          for (const id of sessionIds) {
            try {
              await api.markSessionRead(id, actorId, null);
            } catch {
              // continue
            }
          }
          await controller.refresh();
        }}
        onMarkBatchUnread={async (sessionIds) => {
          selectionTick();
          const actorId = state.currentMemberActorId;
          if (!actorId) return;
          const api = createConfiguredSessionsApi(cloudAuth);
          for (const id of sessionIds) {
            try {
              await api.markSessionUnread(id, actorId);
            } catch {
              // continue
            }
          }
          await controller.refresh();
        }}
        onTogglePin={async (sessionId) => {
          selectionTick();
          await togglePinnedSession(sessionId);
        }}
        pinnedSessionIds={pinnedSessionIds}
        mutedSessionIds={mutedSessionIds}
        activityBySessionId={activityBySessionId}
        onRenameSession={async (sessionId, title) => {
          try {
            await createConfiguredSessionsApi(cloudAuth).renameSession(sessionId, title);
            await controller.refresh();
          } catch (err) {
            showToast("error", err instanceof Error ? err.message : t("Couldn't rename session."));
          }
        }}
        onToggleMute={async (sessionId, muted) => {
          // Optimistic: flip the bell now, put it back if the server refuses.
          setMutedSessionIds((prev) => {
            const next = new Set(prev);
            if (muted) next.add(sessionId);
            else next.delete(sessionId);
            return next;
          });
          try {
            await createSessionMutesApi({
              getAccessToken: cloudAccessToken(cloudAuth),
            }).setMuted(sessionId, muted);
          } catch (err) {
            setMutedSessionIds((prev) => {
              const next = new Set(prev);
              if (muted) next.delete(sessionId);
              else next.add(sessionId);
              return next;
            });
            showToast("error", err instanceof Error ? err.message : t("Couldn't update notifications."));
          }
        }}
        onRefresh={() => {
          void controller.refresh();
        }}
        onSelectSession={(sessionId) => {
          const summary = listState.sessions.find((session) => session.sessionId === sessionId);
          if (summary) rememberOpeningSession(summary);
          prefetchSessionMessages(sessionId);
          if (usesSplitLayout) {
            selectSplitSession(activeTeamId, sessionId);
            return;
          }
          router.push(`/(app)/sessions/${sessionId}`);
        }}
        onShortcuts={() => {
          setShortcutsOpen(true);
        }}
        selectedSessionId={usesSplitLayout ? activeSplitSessionId : null}
        showMenuButton={layoutMode !== "threeColumn"}
        state={listState}
      />
      <HomeComposerBar
        agent={defaultComposerAgent}
        agentName={defaultAgentName}
        onCompose={() => router.push("/(app)/new-session")}
        onPickAgent={() => setAgentPickerOpen(true)}
        onPlus={() => router.push("/(app)/attach?target=new-session")}
        onVoice={() => router.push("/(app)/voice-capture")}
      />
    </View>
  );

  const twoColumnMenuButton =
    layoutMode === "twoColumn" ? (
      <Pressable
        accessibilityLabel={t("Shortcuts")}
        accessibilityRole="button"
        hitSlop={8}
        onPress={() => setShortcutsOpen(true)}
        style={styles.menuButton}
      >
        <Ionicons color={colors.onyx} name="grid-outline" size={22} />
      </Pressable>
    ) : undefined;

  const renderSplitListColumn = () => {
    switch (activeSection) {
      case "sessions":
        return sessionsColumn;
      case "actors":
        return (
          <ActorsListPane
            embedded
            leftButton={twoColumnMenuButton}
            onSelectActor={(actorId) => setSplitDetail({ kind: "actor", actorId })}
          />
        );
      case "skills":
      case "mcp":
      case "env":
        return (
          <TeamResourcesPane
            embedded
            key={activeSection}
            kind={activeSection}
            leftButton={twoColumnMenuButton}
            onSelectItem={(item, actorId) => setSplitDetail({ kind: "resource", item, actorId })}
          />
        );
      case "apps":
        return (
          <TeamAppsPane
            embedded
            leftButton={twoColumnMenuButton}
            onSelectApp={(appId) => setSplitDetail({ kind: "app", appId })}
          />
        );
      case "documents":
        return (
          <DocumentsPane
            embedded
            leftButton={twoColumnMenuButton}
            onSelectDocument={(doc) => setSplitDetail({ kind: "document", ...doc })}
          />
        );
      case "ideas":
        return (
          <IdeasListPane
            embedded
            leftButton={twoColumnMenuButton}
            onSelectIdea={(ideaId) => setSplitDetail({ kind: "idea", ideaId })}
          />
        );
      case "shortcuts":
        return (
          <ShortcutsBrowsePane
            embedded
            leftButton={twoColumnMenuButton}
            onOpenLink={(link) => setSplitDetail({ kind: "link", ...link })}
            onSelectSession={openSplitSession}
          />
        );
    }
  };

  const renderSplitDetailColumn = () => {
    if (activeSection === "sessions") {
      if (activeSplitSessionId) {
        return (
          <SessionDetailPane
            embedded
            focusMessageId={activeSplitFocusMessageId}
            key={activeSplitSessionId}
            sessionId={activeSplitSessionId}
          />
        );
      }
      return <SplitDetailPlaceholder section="sessions" />;
    }
    if (!splitDetail) {
      return <SplitDetailPlaceholder section={activeSection} />;
    }
    switch (splitDetail.kind) {
      case "actor":
        return (
          <ActorDetailPane
            actorId={splitDetail.actorId}
            embedded
            key={splitDetail.actorId}
            onDismissed={() => setSplitDetail(null)}
            onSelectSession={openSplitSession}
          />
        );
      case "idea":
        return (
          <IdeaDetailPane
            embedded
            ideaId={splitDetail.ideaId}
            key={splitDetail.ideaId}
            onDismissed={() => setSplitDetail(null)}
            onSelectSession={openSplitSession}
          />
        );
      case "app":
        return (
          <TeamAppDetailPane
            appId={splitDetail.appId}
            embedded
            key={splitDetail.appId}
            onSelectSession={openSplitSession}
          />
        );
      case "resource":
        return (
          <TeamResourceDetailPane
            actorId={splitDetail.actorId}
            embedded
            item={splitDetail.item}
            key={`${splitDetail.item.kind}:${splitDetail.item.kind === "skills" ? splitDetail.item.skill.id : splitDetail.item.kind === "mcp" ? splitDetail.item.server.id : splitDetail.item.key.keyId}`}
          />
        );
      case "document":
        return (
          <DocumentPreviewPane
            embedded
            key={splitDetail.path}
            name={splitDetail.name}
            path={splitDetail.path}
          />
        );
      case "link":
        return (
          <ShortcutWebScreen
            key={splitDetail.url}
            title={splitDetail.title}
            url={splitDetail.url}
          />
        );
    }
  };

  return (
    <View style={styles.home}>
      {usesSplitLayout ? (
        <View style={styles.splitRow} testID="sessions.splitLayout">
          {layoutMode === "threeColumn" ? (
            <NavSidebar
              activeSection={activeSection}
              appsEnabled={appsEnabled}
              onNavigate={navigateFromSidebar}
              onOpenSettings={() => router.push("/(app)/settings")}
              onSelectSessions={selectSessionsSection}
              profileName={state.currentTeam.name}
              profileSubtitle={`Team · ${state.currentTeam.name}`}
              teamId={activeTeamId}
              width={sidebarWidth}
            />
          ) : null}

          <View style={[styles.listColumn, { width: listWidth }]}>
            {renderSplitListColumn()}
          </View>

          <View style={styles.detailColumn} testID="sessions.splitDetail">
            <PaneWidthProvider width={detailWidth}>
              {renderSplitDetailColumn()}
            </PaneWidthProvider>
          </View>
        </View>
      ) : (
        sessionsColumn
      )}

      <SheetModal
        onRequestClose={() => setAgentPickerOpen(false)}
        presentationStyle="formSheet"
        visible={agentPickerOpen}
      >
        <DefaultAgentPickerSheet
          agents={composerAgents}
          onClose={() => setAgentPickerOpen(false)}
          onPick={pickDefaultAgent}
          selectedAgentId={defaultAgentId}
        />
      </SheetModal>
      <SheetModal
        onRequestClose={dismissZeroAgentSheet}
        visible={zeroAgentSheetOpen}
      >
        <ZeroAgentReminderSheet
          onAdd={() => {
            dismissZeroAgentSheet();
            router.push("/(app)/invite");
          }}
          onDismiss={dismissZeroAgentSheet}
        />
      </SheetModal>
      {layoutMode !== "threeColumn" ? (
        <NavDrawer
          activeSection={usesSplitLayout ? activeSection : "sessions"}
          isPresented={shortcutsOpen}
          onOpen={() => setShortcutsOpen(true)}
          onClose={() => setShortcutsOpen(false)}
          appsEnabled={appsEnabled}
          onNavigate={navigateFromSidebar}
          onOpenSettings={() => router.push("/(app)/settings")}
          onSelectSessions={usesSplitLayout ? selectSessionsSection : undefined}
          profileName={state.currentTeam.name}
          profileSubtitle={`Team · ${state.currentTeam.name}`}
          teamId={activeTeamId}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  columnStack: {
    flex: 1,
  },
  detailColumn: {
    backgroundColor: colors.mist,
    flex: 1,
  },
  home: {
    flex: 1,
  },
  listColumn: {
    backgroundColor: colors.mist,
    borderRightColor: colors.hairline,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  menuButton: {
    alignItems: "center",
    height: 40,
    justifyContent: "center",
    width: 40,
  },
  splitRow: {
    flex: 1,
    flexDirection: "row",
  },
});
