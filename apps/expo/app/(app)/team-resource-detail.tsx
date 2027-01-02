import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";

import { useOnboarding } from "../_layout";
import { createActorsApi } from "../../src/features/actors/actor-api";
import type { Actor } from "../../src/features/actors/actor-types";
import {
  TeamResourceDetailScreen,
  type TeamResourceDetailItem,
} from "../../src/features/actors/screens/TeamResourceDetailScreen";
import { createTeamResourcesApi } from "../../src/features/actors/team-resources-api";
import { cloudAuth } from "../../src/lib/auth/cloud-auth";
import { cloudAccessToken } from "../../src/lib/cloud-api/client";

/**
 * One row of the drawer's 技能 / MCP / 密钥保险箱 catalogs. The list hands the
 * row over as JSON in `item` (there is no per-row endpoint for MCP or env, and
 * the skill page fetches what the row lacks itself).
 */
function parseItem(raw: unknown): TeamResourceDetailItem | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as TeamResourceDetailItem;
    if (value?.kind === "skills" || value?.kind === "mcp" || value?.kind === "env") return value;
  } catch {
    // fall through
  }
  return null;
}

export type TeamResourceDetailPaneProps = {
  item: TeamResourceDetailItem;
  actorId: string | null;
  embedded?: boolean;
};

export default function TeamResourceDetailRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ item?: string; actorId?: string }>();
  const item = useMemo(() => parseItem(params.item), [params.item]);

  useEffect(() => {
    if (!item) router.back();
  }, [item, router]);
  if (!item) return null;

  return (
    <TeamResourceDetailPane
      actorId={typeof params.actorId === "string" && params.actorId ? params.actorId : null}
      item={item}
    />
  );
}

export function TeamResourceDetailPane({
  item,
  actorId,
  embedded = false,
}: TeamResourceDetailPaneProps) {
  const router = useRouter();
  const { state } = useOnboarding();
  const teamId = state.currentTeam?.id ?? "";
  const api = useMemo(
    () => createTeamResourcesApi({ getAccessToken: cloudAccessToken(cloudAuth) }),
    [],
  );
  const [actors, setActors] = useState<Actor[]>([]);

  useEffect(() => {
    if (!teamId || item.kind !== "skills") return;
    let cancelled = false;
    createActorsApi({ getAccessToken: cloudAccessToken(cloudAuth) })
      .listActors(teamId)
      .then((rows) => {
        if (!cancelled) setActors(rows);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [item.kind, teamId]);

  return (
    <TeamResourceDetailScreen
      // The agent the Skills page was showing; the caller when opened without one.
      actorId={actorId || state.currentMemberActorId || null}
      actorName={(id) => actors.find((actor) => actor.actorId === id)?.displayName ?? null}
      api={api}
      item={item}
      onClose={embedded ? undefined : () => router.back()}
      teamId={teamId}
    />
  );
}
