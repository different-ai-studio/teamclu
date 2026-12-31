import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useConnectedAgentsStore, useOnboarding } from "../_layout";
import { createActorsApi } from "../../src/features/actors/actor-api";
import type { ConnectedAgentsStoreState } from "../../src/features/actors/connected-agents-store";
import {
  loadStoredSubjectAgentId,
  manageableAgents,
  pickSubjectAgent,
  saveStoredSubjectAgentId,
} from "../../src/features/actors/resource-subject-agent";
import { ActorResourceListScreen } from "../../src/features/actors/screens/ActorResourceListScreen";
import type { TeamResourceDetailItem } from "../../src/features/actors/screens/TeamResourceDetailScreen";
import {
  createTeamResourcesApi,
  type TeamEnvSecret,
  type TeamMcpServer,
  isActorScopedResource,
  type TeamResourceKind,
  type TeamSkill,
} from "../../src/features/actors/team-resources-api";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";

function parseKind(value: unknown): TeamResourceKind {
  return value === "mcp" || value === "env" ? value : "skills";
}

const noopSubscribe = () => () => {};
const emptyAgentsState: ConnectedAgentsStoreState = {
  agents: [],
  presenceByAgentId: new Map(),
  isLoading: false,
  errorMessage: null,
};
const getEmptyAgentsState = () => emptyAgentsState;

export type TeamResourcesPaneProps = {
  kind: TeamResourceKind;
  embedded?: boolean;
  leftButton?: ReactNode;
  onSelectItem?: (item: TeamResourceDetailItem, actorId: string | null) => void;
};

/**
 * The nav drawer's 技能 / MCP / 密钥保险箱 pages: the whole team catalog, not
 * one actor's installs. Skills and MCP are installed per agent, so — like the
 * desktop — those two pick an agent first and badge the rows with its
 * installs. Env has no actor dimension.
 */
export default function TeamResourcesRoute() {
  const params = useLocalSearchParams<{ kind?: string }>();
  return <TeamResourcesPane kind={parseKind(params.kind)} />;
}

export function TeamResourcesPane({
  kind,
  embedded = false,
  leftButton,
  onSelectItem,
}: TeamResourcesPaneProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const { state } = useOnboarding();
  const teamId = state.currentTeam?.id ?? "";
  const usesAgent = isActorScopedResource(kind);

  const agentsStore = useConnectedAgentsStore();
  const agentsState = useSyncExternalStore(
    agentsStore?.subscribe ?? noopSubscribe,
    agentsStore?.getState ?? getEmptyAgentsState,
    agentsStore?.getState ?? getEmptyAgentsState,
  );
  const agents = useMemo(() => manageableAgents(agentsState.agents), [agentsState.agents]);
  const [storedAgentId, setStoredAgentId] = useState<string | null | undefined>(undefined);
  const [defaultAgentId, setDefaultAgentId] = useState<string | null>(null);

  useEffect(() => {
    if (!usesAgent) return;
    let cancelled = false;
    void loadStoredSubjectAgentId().then((id) => {
      if (!cancelled) setStoredAgentId(id);
    });
    return () => {
      cancelled = true;
    };
  }, [usesAgent]);

  useEffect(() => {
    if (!usesAgent || !teamId) return;
    let cancelled = false;
    createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
      .getEffectiveDefaultAgent(teamId)
      .then((id) => {
        if (!cancelled) setDefaultAgentId(id);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [teamId, usesAgent]);

  // The store is filled when the drawer's sessions page mounts; reload if empty.
  useEffect(() => {
    if (usesAgent && agentsStore && agentsState.agents.length === 0 && !agentsState.isLoading) {
      void agentsStore.reload();
    }
    // Only on entry: a team with no agents must not reload forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsStore, usesAgent]);

  const actorId = usesAgent
    ? pickSubjectAgent(agentsState.agents, storedAgentId ?? null, defaultAgentId)
    : null;
  // Wait for the stored pick before the first fetch, so it does not load twice.
  const agentReady = !usesAgent || storedAgentId !== undefined;

  const selectAgent = (agentId: string) => {
    setStoredAgentId(agentId);
    void saveStoredSubjectAgentId(agentId);
  };

  const [skills, setSkills] = useState<TeamSkill[]>([]);
  const [servers, setServers] = useState<TeamMcpServer[]>([]);
  const [envKeys, setEnvKeys] = useState<TeamEnvSecret[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const load = useCallback(
    async (isCancelled: () => boolean) => {
      if (!teamId) {
        setErrorMessage(t("Not signed in to a team."));
        return;
      }
      if (!agentReady) return;
      const api = createTeamResourcesApi({ getAccessToken: cloudAccessToken(cloudAuth) });
      try {
        if (kind === "skills") {
          const rows = await api.listSkills(teamId, actorId);
          if (!isCancelled()) setSkills(rows);
        } else if (kind === "mcp") {
          const rows = await api.listMcpServers(teamId, actorId);
          if (!isCancelled()) setServers(rows);
        } else {
          const rows = await api.listEnvSecrets(teamId);
          if (!isCancelled()) setEnvKeys(rows);
        }
        if (!isCancelled()) setErrorMessage(null);
      } catch (err) {
        if (!isCancelled()) {
          setErrorMessage(err instanceof Error ? err.message : t("Couldn't load resources."));
        }
      }
    },
    [actorId, agentReady, kind, t, teamId],
  );

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setErrorMessage(null);
    void load(() => cancelled).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [load]);

  const refresh = () => {
    setIsRefreshing(true);
    void load(() => false).finally(() => setIsRefreshing(false));
  };

  return (
    <ActorResourceListScreen
      actorName={state.currentTeam?.name ?? ""}
      agentPicker={
        usesAgent
          ? {
              agents,
              selectedId: actorId,
              isLoading: agentsState.isLoading,
              onSelect: selectAgent,
            }
          : undefined
      }
      envKeys={envKeys}
      errorMessage={errorMessage}
      isLoading={isLoading}
      isRefreshing={isRefreshing}
      kind={kind}
      leftButton={leftButton}
      onClose={embedded ? undefined : () => router.back()}
      onOpen={(item) => {
        if (onSelectItem) {
          onSelectItem(item, actorId);
          return;
        }
        router.push({
          pathname: "/(app)/team-resource-detail",
          params: { item: JSON.stringify(item), actorId: actorId ?? "" },
        });
      }}
      onRefresh={refresh}
      scope="team"
      servers={servers}
      skills={skills}
    />
  );
}
