import { useLocalSearchParams, useRouter } from "expo-router";
import * as Clipboard from "expo-clipboard";
import * as ImagePicker from "expo-image-picker";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Share } from "react-native";

import { useConnectedAgentsStore, useOnboarding, useTeamMqtt } from "../_layout";
import { createActorsApi, type ActorClientVersion } from "../../src/features/actors/actor-api";
import { createAgentAccessApi } from "../../src/features/actors/agent-access-api";
import {
  canManageAuthorizedHumans,
  canEditAgentAvatar,
  canRemoveActor,
} from "../../src/features/actors/actor-management";
import type { Actor } from "../../src/features/actors/actor-types";
import type { AgentAuthorizedHuman } from "../../src/features/actors/connected-agent-types";
import {
  daemonClientVersions,
  requestDaemonUpdate,
} from "../../src/features/actors/daemon-update";
import { createLeaderboardApi } from "../../src/features/actors/leaderboard-api";
import {
  loadMemberActivityStats,
  MEMBER_TOKEN_PERIOD,
  type MemberActivityStats,
} from "../../src/features/actors/member-activity-stats";
import {
  ActorDetailScreen,
  type AgentWorkspaceChoice,
} from "../../src/features/actors/screens/ActorDetailScreen";
import {
  createTeamResourcesApi,
  type TeamResourceCounts,
} from "../../src/features/actors/team-resources-api";
import { createWorkspacesApi } from "../../src/features/workspaces/workspace-api";
import { createConfiguredSessionsApi } from "../../src/features/sessions/api-provider";
import { loadTeamSessionsPreferCache } from "../../src/features/sessions/session-cache";
import { createIdeasApi } from "../../src/features/ideas/idea-api";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";
import { createRuntimeRpcClient } from "../../src/lib/teamclu/runtime-rpc";
import { showToast } from "../../src/ui/Toast";
import { uploadAvatar } from "../../src/features/sessions/attachment-upload";
import { toUploadableJpeg } from "../../src/features/sessions/recent-photo-jpeg";

/** Same cap as the profile editor and iOS `AvatarImagePreparation`. */
const AVATAR_UPLOAD_MAX_DIMENSION = 1024;

type RecentSession = {
  sessionId: string;
  title: string;
  lastMessageAt: string;
};

export type ActorDetailPaneProps = {
  actorId: string | null;
  embedded?: boolean;
  onDismissed?: () => void;
  onSelectSession?: (sessionId: string) => void;
};

export default function ActorDetailRoute() {
  const params = useLocalSearchParams<{ actorId?: string }>();
  const actorId = typeof params.actorId === "string" ? params.actorId : null;
  return <ActorDetailPane actorId={actorId} />;
}

export function ActorDetailPane({
  actorId,
  embedded = false,
  onDismissed,
  onSelectSession,
}: ActorDetailPaneProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const { state } = useOnboarding();
  const teamMqtt = useTeamMqtt();
  const teamId = state.currentTeam?.id ?? "";
  const isMe = actorId !== null && actorId === state.currentMemberActorId;
  const connectedAgentsStore = useConnectedAgentsStore();
  // Agents the viewer can reach — the new-session screen can only seat one of
  // those, so the "start a chat" button hides for the rest.
  const [reachableAgentIds, setReachableAgentIds] = useState<ReadonlySet<string>>(new Set());
  // `isOwner` from `GET /v1/teams/:id/agents/connected` — the same owner bit
  // FC checks before minting a `daemon:update` grant.
  const [ownedAgentIds, setOwnedAgentIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!connectedAgentsStore) return;
    const read = () => {
      const agents = connectedAgentsStore.getState().agents;
      setReachableAgentIds(new Set(agents.map((agent) => agent.agentId)));
      setOwnedAgentIds(
        new Set(agents.filter((agent) => agent.isOwner).map((agent) => agent.agentId)),
      );
    };
    read();
    return connectedAgentsStore.subscribe(read);
  }, [connectedAgentsStore]);

  const actorsApi = useMemo(
    () => createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
    [],
  );
  const agentAccessApi = useMemo(
    () => createAgentAccessApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
    [],
  );
  const workspacesApi = useMemo(
    () => createWorkspacesApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
    [],
  );
  const teamResourcesApi = useMemo(
    () => createTeamResourcesApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
    [],
  );

  const [actor, setActor] = useState<Actor | null>(null);
  const [agentIsOwner, setAgentIsOwner] = useState(false);
  const [agentAccessRole, setAgentAccessRole] = useState<string | null>(null);
  const [allActors, setAllActors] = useState<Actor[]>([]);
  const [agentWorkspaces, setAgentWorkspaces] = useState<AgentWorkspaceChoice[]>([]);
  const [authorizedHumans, setAuthorizedHumans] = useState<AgentAuthorizedHuman[]>([]);
  const [isCreatingReinvite, setIsCreatingReinvite] = useState(false);
  const [isAddingAgentWorkspace, setIsAddingAgentWorkspace] = useState(false);
  const [isGrantingAuthorizedHuman, setIsGrantingAuthorizedHuman] = useState(false);
  const [isLoadingAuthorizedHumans, setIsLoadingAuthorizedHumans] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [isRevokingAuthorizedHuman, setIsRevokingAuthorizedHuman] = useState(false);
  const [isRemovingAgentWorkspace, setIsRemovingAgentWorkspace] = useState(false);
  const [isSavingAgentDefaults, setIsSavingAgentDefaults] = useState(false);
  const [isUpdatingAgentVisibility, setIsUpdatingAgentVisibility] = useState(false);
  const [isUpdatingAgentAvatar, setIsUpdatingAgentAvatar] = useState(false);
  const [recentSessions, setRecentSessions] = useState<RecentSession[]>([]);
  const [memberStats, setMemberStats] = useState<MemberActivityStats | null>(null);
  const [resourceCounts, setResourceCounts] = useState<TeamResourceCounts | null>(null);
  const [myDefaultAgentId, setMyDefaultAgentId] = useState<string | null>(null);
  const [isSavingMyDefaultAgent, setIsSavingMyDefaultAgent] = useState(false);
  const [daemonVersions, setDaemonVersions] = useState<ActorClientVersion[] | null>(null);
  const canRemove = canRemoveActor({
    actorId,
    currentMemberActorId: state.currentMemberActorId,
    currentTeamRole: state.currentTeam?.role,
    agentAccessRole,
  });
  const canManageAccess = canManageAuthorizedHumans({
    actorType: actor?.actorType,
    isOwner: agentIsOwner,
  });
  // Workspaces are the daemon's to accept, not an owner privilege: iOS offers
  // "add workspace" to anyone who can reach the agent over MQTT. Gating it on
  // `role === "owner"` hid it from everyone, because the permission endpoint
  // answers "admin" even for the member who invited the agent — so a freshly
  // invited agent could never get a workspace and no session could start on it.
  const canManageWorkspaces = actor?.actorType === "agent" && teamMqtt != null;
  const authorizedHumanIds = new Set(authorizedHumans.map((human) => human.id));
  const authorizedMemberCandidates = allActors.filter(
    (row) =>
      row.actorType === "member" &&
      row.actorId !== state.currentMemberActorId &&
      !authorizedHumanIds.has(row.actorId),
  );

  // Three concurrent reads that decorate an agent's header; a failing leg
  // reports 0 rather than blanking the screen (iOS
  // `TeamResourceRepository.counts`). A person's page draws none of them.
  useEffect(() => {
    if (!teamId || !actorId || actor?.actorType !== "agent") return;
    let cancelled = false;
    void teamResourcesApi.counts(teamId, actorId).then((counts) => {
      if (!cancelled) setResourceCounts(counts);
    });
    return () => {
      cancelled = true;
    };
  }, [actor?.actorType, actorId, teamId, teamResourcesApi]);

  // The agent's daemon version(s), for everyone who can open the page.
  const reloadDaemonVersions = useCallback(async () => {
    if (!actorId) return;
    try {
      setDaemonVersions(daemonClientVersions(await actorsApi.getActorClientVersions(actorId)));
    } catch {
      setDaemonVersions([]);
    }
  }, [actorId, actorsApi]);

  useEffect(() => {
    setDaemonVersions(null);
    if (!actorId || actor?.actorType !== "agent") return;
    let cancelled = false;
    void actorsApi
      .getActorClientVersions(actorId)
      .then((rows) => {
        if (!cancelled) setDaemonVersions(daemonClientVersions(rows));
      })
      .catch(() => {
        if (!cancelled) setDaemonVersions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [actor?.actorType, actorId, actorsApi]);

  const ownsAgent =
    actor?.actorType === "agent" &&
    (agentIsOwner || (actorId !== null && ownedAgentIds.has(actorId)));

  const runDaemonUpdate = useCallback(
    async (install: boolean) => {
      if (!actorId || !teamId || !teamMqtt || !state.currentMemberActorId) {
        throw new Error(t("Daemon routing is unavailable."));
      }
      const rpc = createRuntimeRpcClient({
        mqtt: teamMqtt,
        teamId,
        requesterActorId: state.currentMemberActorId,
      });
      // Each call mints its own grant: they are single-use and bound to one
      // request id, so the install after a check cannot reuse the check's.
      return requestDaemonUpdate({
        agentId: actorId,
        teamId,
        install,
        mintGrant: agentAccessApi.mintManagementGrant,
        rpc,
      });
    },
    [actorId, agentAccessApi, state.currentMemberActorId, t, teamId, teamMqtt],
  );

  // A person's equivalent: tokens this month and ideas still on the board
  // (iOS #1568). Null until loaded, so the row shows "—", not a fake zero.
  useEffect(() => {
    if (!teamId || !actorId || actor?.actorType !== "member") return;
    let cancelled = false;
    setMemberStats(null);
    const getAccessToken = cloudAccessToken(cloudAuth);
    void loadMemberActivityStats({
      actorId,
      loadLeaderboard: () =>
        createLeaderboardApi({ getAccessToken }).getLeaderboard(teamId, MEMBER_TOKEN_PERIOD),
      loadIdeas: () => createIdeasApi({ getAccessToken }).listIdeas(teamId),
    }).then((next) => {
      if (!cancelled) setMemberStats(next);
    });
    return () => {
      cancelled = true;
    };
  }, [actor?.actorType, actorId, teamId]);

  // `members.default_agent_id` — the viewer's own default, distinct from the
  // agent-owned defaults below and from the team-wide default in Settings.
  useEffect(() => {
    if (!teamId || actor?.actorType !== "agent") return;
    let cancelled = false;
    void actorsApi
      .getMemberDefaultAgent(teamId)
      .then((id) => {
        if (!cancelled) setMyDefaultAgentId(id);
      })
      .catch(() => {
        if (!cancelled) setMyDefaultAgentId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [actor?.actorType, actorsApi, teamId]);

  const setMyDefaultAgent = useCallback(
    async (makeDefault: boolean) => {
      if (!teamId || !actorId || isSavingMyDefaultAgent) return;
      setIsSavingMyDefaultAgent(true);
      try {
        const next = await actorsApi.setMemberDefaultAgent(
          teamId,
          makeDefault ? actorId : null,
        );
        setMyDefaultAgentId(next);
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't update your default agent."),
        );
      } finally {
        setIsSavingMyDefaultAgent(false);
      }
    },
    [actorId, actorsApi, isSavingMyDefaultAgent, teamId],
  );

  const reloadAgentWorkspaces = useCallback(async () => {
    if (!teamId) return;
    try {
      const rows = await workspacesApi.list(teamId);
      setAgentWorkspaces(
        rows
          .filter((w) => !w.archived)
          .map((w) => ({ id: w.id, name: w.name, path: w.path, agentId: w.agentId }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    } catch {
      setAgentWorkspaces([]);
    }
  }, [teamId, workspacesApi]);

  const refresh = useCallback(async () => {
    if (!teamId || !actorId) return;
    setIsRefreshing(true);
    try {
      const rows = await actorsApi.listActors(teamId);
      setAllActors(rows);
      const found = rows.find((row) => row.actorId === actorId) ?? null;
      if (found?.actorType === "agent") {
        // Directory drops owner; re-hydrate owner-gating from agent-access so it
        // survives a refresh. Daemon routing uses the actor id directly.
        const role = state.currentMemberActorId
          ? await agentAccessApi
              .agentAccessRole(actorId, state.currentMemberActorId)
              .catch(() => null)
          : null;
        setAgentIsOwner(role === "owner");
        setAgentAccessRole(role);
        setActor(found);
      } else {
        setAgentIsOwner(false);
        setAgentAccessRole(null);
        setActor(found);
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [actorId, teamId, actorsApi, agentAccessApi, state.currentMemberActorId]);

  useEffect(() => {
    if (!teamId || !actorId) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    void (async () => {
      try {
        const rows = await actorsApi.listActors(teamId);
        if (cancelled) return;
        const nextActor = rows.find((row) => row.actorId === actorId) ?? null;
        setAllActors(rows);
        setActor(nextActor);
        setAgentIsOwner(false);
        setAgentAccessRole(null);

        if (nextActor?.actorType === "agent") {
          setIsLoadingAuthorizedHumans(true);
          const [authorizedRows, role, workspaceRows] = await Promise.all([
            agentAccessApi.listAuthorizedHumans(actorId),
            state.currentMemberActorId
              ? agentAccessApi
                  .agentAccessRole(actorId, state.currentMemberActorId)
                  .catch(() => null)
              : Promise.resolve(null),
            workspacesApi.list(teamId).catch(() => []),
          ]);
          if (cancelled) return;
          setAuthorizedHumans(authorizedRows);
          setAgentIsOwner(role === "owner");
          setAgentAccessRole(role);
          // Daemon routing uses the agent's actor id directly; no device-id merge.
          setAgentWorkspaces(
            workspaceRows
              .filter((w) => !w.archived)
              .map((w) => ({ id: w.id, name: w.name, path: w.path, agentId: w.agentId }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          );
          setIsLoadingAuthorizedHumans(false);
        } else {
          setAuthorizedHumans([]);
          setAgentWorkspaces([]);
        }

        const sessionIds = await actorsApi.listActorSessionIds(actorId);
        if (cancelled) return;
        const sessionIdSet = new Set(sessionIds);
        const teamSessions = teamId
          ? await loadTeamSessionsPreferCache(teamId, (id) =>
              createConfiguredSessionsApi(cloudAuth).listSessions(id),
            )
          : [];
        if (cancelled) return;
        const sessions = teamSessions
          .filter((s) => sessionIdSet.has(s.sessionId))
          .map((s) => ({
            sessionId: s.sessionId,
            title: s.title ?? "",
            lastMessageAt: s.lastMessageAt ?? "",
          }))
          .sort((a, b) => {
            const ams = Date.parse(a.lastMessageAt) || 0;
            const bms = Date.parse(b.lastMessageAt) || 0;
            return bms - ams;
          })
          .slice(0, 5);
        setRecentSessions(sessions);
      } catch {
        if (!cancelled) {
          setActor(null);
          setAllActors([]);
          setAgentWorkspaces([]);
          setAuthorizedHumans([]);
          setRecentSessions([]);
        }
      } finally {
        if (!cancelled) setIsLoadingAuthorizedHumans(false);
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [actorId, teamId, actorsApi, agentAccessApi, workspacesApi, state.currentMemberActorId]);

  const reloadAuthorizedHumans = useCallback(async () => {
    if (!actorId || actor?.actorType !== "agent") return;
    setIsLoadingAuthorizedHumans(true);
    try {
      const rows = await agentAccessApi.listAuthorizedHumans(actorId);
      setAuthorizedHumans(rows);
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't load authorized members."),
        );
    } finally {
      setIsLoadingAuthorizedHumans(false);
    }
  }, [actor?.actorType, actorId, agentAccessApi]);

  const removeActor = useCallback(() => {
    if (!actorId || !actor || isRemoving) return;
    Alert.alert(
      t("Remove actor"),
      t("Remove {{value}} from the team?", { value: actor.displayName }),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Remove"),
          style: "destructive",
          onPress: () => {
            setIsRemoving(true);
            void actorsApi
              .removeActor(actorId)
              .then(() => {
                showToast("success", t("Actor removed from team."));
                if (embedded) onDismissed?.();
                else router.back();
              })
              .catch((err) => {
                showToast(
                  "error",
                  err instanceof Error ? err.message : t("Couldn't remove actor."),
                );
              })
              .finally(() => {
                setIsRemoving(false);
              });
          },
        },
      ],
    );
  }, [actor, actorId, actorsApi, isRemoving, router, t]);

  const createReinvite = useCallback(async () => {
    if (!teamId || !actor || isCreatingReinvite) return;
    setIsCreatingReinvite(true);
    try {
      const invite = await actorsApi.createReinvite({ teamId, actor });
      await Clipboard.setStringAsync(invite.deeplink);
      showToast("success", t("Invite link copied."));
      await Share.share({ message: invite.deeplink });
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : t("Couldn't create invite link."),
      );
    } finally {
      setIsCreatingReinvite(false);
    }
  }, [actor, actorsApi, isCreatingReinvite, teamId]);

  const grantAuthorizedHuman = useCallback(
    async (memberActorId: string) => {
      if (!actorId || !state.currentMemberActorId || isGrantingAuthorizedHuman) return;
      setIsGrantingAuthorizedHuman(true);
      try {
        await agentAccessApi.grantAuthorizedHuman(
          actorId,
          memberActorId,
          "prompt",
          state.currentMemberActorId,
        );
        showToast("success", t("Member authorized."));
        await reloadAuthorizedHumans();
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't authorize member."),
        );
      } finally {
        setIsGrantingAuthorizedHuman(false);
      }
    },
    [
      actorId,
      agentAccessApi,
      isGrantingAuthorizedHuman,
      reloadAuthorizedHumans,
      state.currentMemberActorId,
    ],
  );

  const revokeAuthorizedHuman = useCallback(
    async (memberActorId: string) => {
      if (!actorId || isRevokingAuthorizedHuman) return;
      setIsRevokingAuthorizedHuman(true);
      try {
        await agentAccessApi.revokeAuthorizedHuman(actorId, memberActorId);
        showToast("success", t("Member access revoked."));
        await reloadAuthorizedHumans();
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't revoke member access."),
        );
      } finally {
        setIsRevokingAuthorizedHuman(false);
      }
    },
    [actorId, agentAccessApi, isRevokingAuthorizedHuman, reloadAuthorizedHumans],
  );

  const updateAgentDefaults = useCallback(
    async (patch: { defaultWorkspaceId?: string | null; defaultAgentType?: string | null }) => {
      if (!actorId || !actor || isSavingAgentDefaults) return;
      setIsSavingAgentDefaults(true);
      try {
        await actorsApi.updateAgentDefaults(actorId, patch);
        setActor((prev) =>
          prev?.actorId === actorId
            ? {
                ...prev,
                defaultWorkspaceId:
                  patch.defaultWorkspaceId === undefined
                    ? prev.defaultWorkspaceId
                    : patch.defaultWorkspaceId,
                defaultAgentType:
                  patch.defaultAgentType === undefined
                    ? prev.defaultAgentType
                    : patch.defaultAgentType,
                agentKind:
                  patch.defaultAgentType === undefined
                    ? prev.agentKind
                    : patch.defaultAgentType,
              }
            : prev,
        );
        showToast("success", t("Agent defaults saved."));
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't save agent defaults."),
        );
      } finally {
        setIsSavingAgentDefaults(false);
      }
    },
    [actor, actorId, actorsApi, isSavingAgentDefaults],
  );

  const addAgentWorkspace = useCallback(
    async (path: string) => {
      if (actor?.actorType !== "agent" || !actor?.actorId || !teamMqtt || !teamId || !state.currentMemberActorId) {
        showToast("error", t("Daemon routing is unavailable."));
        return;
      }
      if (isAddingAgentWorkspace) return;
      setIsAddingAgentWorkspace(true);
      try {
        const rpc = createRuntimeRpcClient({
          mqtt: teamMqtt,
          teamId,
          requesterActorId: state.currentMemberActorId,
        });
        await rpc.addWorkspace({
          targetActorId: actor.actorId,
          path,
          timeoutMs: 25_000,
        });
        showToast("success", t("Workspace add requested."));
        await Promise.all([refresh(), reloadAgentWorkspaces()]);
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't add workspace."),
        );
      } finally {
        setIsAddingAgentWorkspace(false);
      }
    },
    [
      actor?.actorType,
      actor?.actorId,
      isAddingAgentWorkspace,
      reloadAgentWorkspaces,
      refresh,
      state.currentMemberActorId,
      teamId,
      teamMqtt,
    ],
  );

  const removeAgentWorkspace = useCallback(
    async (workspaceId: string) => {
      if (actor?.actorType !== "agent" || !actor?.actorId || !teamMqtt || !teamId || !state.currentMemberActorId) {
        showToast("error", t("Daemon routing is unavailable."));
        return;
      }
      if (isRemovingAgentWorkspace) return;
      setIsRemovingAgentWorkspace(true);
      try {
        // The cloud row is what lists the workspace, and the daemon no longer
        // owns it: its `remove_workspace` answers success and does nothing
        // ("WorkspaceStore removed; cloud archive not yet implemented"), so
        // the row stayed and the trash button looked broken. Archive it here;
        // the daemon is told afterwards so it can drop anything it caches.
        await workspacesApi.setArchived(workspaceId, true);
        const rpc = createRuntimeRpcClient({
          mqtt: teamMqtt,
          teamId,
          requesterActorId: state.currentMemberActorId,
        });
        void rpc
          .removeWorkspace({ targetActorId: actor.actorId, workspaceId, timeoutMs: 25_000 })
          .catch(() => {});
        showToast("success", t("Workspace remove requested."));
        await Promise.all([refresh(), reloadAgentWorkspaces()]);
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't remove workspace."),
        );
      } finally {
        setIsRemovingAgentWorkspace(false);
      }
    },
    [
      actor?.actorType,
      actor?.actorId,
      isRemovingAgentWorkspace,
      reloadAgentWorkspaces,
      refresh,
      state.currentMemberActorId,
      teamId,
      teamMqtt,
      workspacesApi,
    ],
  );

  const updateAgentVisibility = useCallback(
    async (visibility: "team" | "personal") => {
      if (!actorId || !actor || isUpdatingAgentVisibility) return;
      setIsUpdatingAgentVisibility(true);
      try {
        if (visibility === "team") {
          await agentAccessApi.shareAgentToTeam(actorId);
        } else {
          await agentAccessApi.makeAgentPersonal(actorId);
        }
        setActor((prev) => (prev?.actorId === actorId ? { ...prev, visibility } : prev));
        showToast(
          "success",
          visibility === "team" ? t("Agent shared to team.") : t("Agent made personal."),
        );
        await refresh();
      } catch (err) {
        showToast(
          "error",
          err instanceof Error ? err.message : t("Couldn't update agent visibility."),
        );
      } finally {
        setIsUpdatingAgentVisibility(false);
      }
    },
    [actor, actorId, agentAccessApi, isUpdatingAgentVisibility, refresh],
  );

  // Owner of the agent, or a team owner/admin. The image goes into the
  // signed-in member's own avatars folder — the only one the storage policy
  // lets a member write — so it needs their member actor id.
  const mayEditAgentAvatar = canEditAgentAvatar({
    actorType: actor?.actorType,
    currentMemberActorId: state.currentMemberActorId,
    currentTeamRole: state.currentTeam?.role,
    ownsAgent,
  });

  const setAgentAvatar = useCallback(
    async (pick: boolean) => {
      const uploaderId = state.currentMemberActorId;
      if (!actorId || !uploaderId || isUpdatingAgentAvatar) return;
      try {
        let avatarUrl: string | null = null;
        if (pick) {
          const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
          if (!permission.granted) {
            showToast("error", t("Photo library permission denied."));
            return;
          }
          const picked = await ImagePicker.launchImageLibraryAsync({
            allowsEditing: true,
            aspect: [1, 1],
            mediaTypes: ["images"],
            quality: 0.9,
          });
          if (picked.canceled || picked.assets.length === 0) return;
          const asset = picked.assets[0];
          setIsUpdatingAgentAvatar(true);
          const prepared = await toUploadableJpeg(
            {
              uri: asset.uri,
              width: asset.width,
              height: asset.height,
              mime: asset.mimeType ?? undefined,
            },
            AVATAR_UPLOAD_MAX_DIMENSION,
          );
          avatarUrl = await uploadAvatar({
            getAccessToken: cloudAccessToken(cloudAuth),
            actorId: uploaderId,
            localUri: prepared.uri,
            fallbackMime: prepared.mime ?? asset.mimeType ?? "image/jpeg",
          });
        } else {
          setIsUpdatingAgentAvatar(true);
        }
        await actorsApi.updateOwnedAgentAvatar(actorId, avatarUrl);
        setActor((prev) => (prev?.actorId === actorId ? { ...prev, avatarUrl } : prev));
        await refresh();
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : t("Could not update the photo."));
      } finally {
        setIsUpdatingAgentAvatar(false);
      }
    },
    [actorId, actorsApi, isUpdatingAgentAvatar, refresh, state.currentMemberActorId, t],
  );

  const editAgentAvatar = useCallback(() => {
    if (!actor?.avatarUrl) {
      void setAgentAvatar(true);
      return;
    }
    Alert.alert(t("Change Photo"), undefined, [
      { text: t("Choose Photo"), onPress: () => void setAgentAvatar(true) },
      { text: t("Remove Photo"), style: "destructive", onPress: () => void setAgentAvatar(false) },
      { text: t("Cancel"), style: "cancel" },
    ]);
  }, [actor?.avatarUrl, setAgentAvatar, t]);

  return (
    <ActorDetailScreen
      actor={actor}
      agentWorkspaces={agentWorkspaces}
      authorizedHumans={authorizedHumans}
      authorizedMemberCandidates={authorizedMemberCandidates}
      isLoading={isLoading}
      isAddingAgentWorkspace={isAddingAgentWorkspace}
      isCreatingReinvite={isCreatingReinvite}
      isGrantingAuthorizedHuman={isGrantingAuthorizedHuman}
      isLoadingAuthorizedHumans={isLoadingAuthorizedHumans}
      isMe={isMe}
      isMyDefaultAgent={actorId !== null && myDefaultAgentId === actorId}
      isRefreshing={isRefreshing}
      isRemoving={isRemoving}
      isRemovingAgentWorkspace={isRemovingAgentWorkspace}
      isRevokingAuthorizedHuman={isRevokingAuthorizedHuman}
      isSavingAgentDefaults={isSavingAgentDefaults}
      isSavingMyDefaultAgent={isSavingMyDefaultAgent}
      isUpdatingAgentVisibility={isUpdatingAgentVisibility}
      isUpdatingAgentAvatar={isUpdatingAgentAvatar}
      onEditAgentAvatar={mayEditAgentAvatar ? editAgentAvatar : undefined}
      daemonVersions={actor?.actorType === "agent" ? daemonVersions : null}
      onDaemonUpdate={ownsAgent && teamMqtt ? runDaemonUpdate : undefined}
      onClose={embedded ? undefined : () => router.back()}
      onAddAgentWorkspace={canManageWorkspaces ? addAgentWorkspace : undefined}
      onCreateReinvite={canRemove ? createReinvite : undefined}
      onGrantAuthorizedHuman={canManageAccess ? grantAuthorizedHuman : undefined}
      onMakeAgentPersonal={
        canManageAccess && actor?.visibility !== "personal"
          ? () => void updateAgentVisibility("personal")
          : undefined
      }
      onRefresh={() => {
        void Promise.all([refresh(), reloadAuthorizedHumans(), reloadDaemonVersions()]);
      }}
      onRemoveActor={canRemove ? removeActor : undefined}
      onRemoveAgentWorkspace={canManageWorkspaces ? removeAgentWorkspace : undefined}
      onRevokeAuthorizedHuman={canManageAccess ? revokeAuthorizedHuman : undefined}
      onSetMyDefaultAgent={
        actor?.actorType === "agent"
          ? (makeDefault) => void setMyDefaultAgent(makeDefault)
          : undefined
      }
      onSelectResource={
        actorId
          ? (kind) => {
              const name = encodeURIComponent(actor?.displayName ?? t("This actor"));
              router.push(
                `/(app)/actor-resources?actorId=${encodeURIComponent(actorId)}&actorName=${name}&kind=${kind}`,
              );
            }
          : undefined
      }
      onSelectSession={(sessionId) => {
        if (onSelectSession) {
          onSelectSession(sessionId);
          return;
        }
        router.replace(`/(app)/sessions/${sessionId}`);
      }}
      onStartSession={
        actorId &&
        actor &&
        !isMe &&
        (actor.actorType === "member" ||
          (actor.actorType === "agent" && reachableAgentIds.has(actorId)))
          ? () => router.push(`/(app)/new-session?actorId=${encodeURIComponent(actorId)}`)
          : undefined
      }
      onShareAgentToTeam={
        canManageAccess && actor?.visibility === "personal"
          ? () => void updateAgentVisibility("team")
          : undefined
      }
      onUpdateAgentDefaults={actor?.actorType === "agent" ? updateAgentDefaults : undefined}
      recentSessions={recentSessions}
      resourceCounts={resourceCounts}
      memberStats={memberStats}
      onOpenMemberIdeas={
        actorId
          ? () => {
              const name = encodeURIComponent(actor?.displayName ?? t("This actor"));
              router.push(
                `/(app)/actor-ideas?actorId=${encodeURIComponent(actorId)}&actorName=${name}`,
              );
            }
          : undefined
      }
    />
  );
}
