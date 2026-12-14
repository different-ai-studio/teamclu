import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useOnboarding } from "../_layout";
import { ActorResourceListScreen } from "../../src/features/actors/screens/ActorResourceListScreen";
import {
  createTeamResourcesApi,
  type TeamEnvSecret,
  type TeamMcpServer,
  type TeamResourceKind,
  type TeamSkill,
} from "../../src/features/actors/team-resources-api";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";

function parseKind(value: unknown): TeamResourceKind {
  return value === "mcp" || value === "env" ? value : "skills";
}

/**
 * The nav drawer's 技能 / MCP / 密钥保险箱 pages: the whole team catalog, not
 * one actor's installs. `installed` is decorated for the caller's own member
 * actor, so the badge means "I have it".
 */
export default function TeamResourcesRoute() {
  const { t } = useTranslation();
  const router = useRouter();
  const { state } = useOnboarding();
  const params = useLocalSearchParams<{ kind?: string }>();
  const kind = parseKind(params.kind);
  const teamId = state.currentTeam?.id ?? "";
  const actorId = state.currentMemberActorId ?? null;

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
    [actorId, kind, t, teamId],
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
      envKeys={envKeys}
      errorMessage={errorMessage}
      isLoading={isLoading}
      isRefreshing={isRefreshing}
      kind={kind}
      onClose={() => router.back()}
      onOpen={(item) =>
        router.push({ pathname: "/(app)/team-resource-detail", params: { item: JSON.stringify(item) } })
      }
      onRefresh={refresh}
      scope="team"
      servers={servers}
      skills={skills}
    />
  );
}
