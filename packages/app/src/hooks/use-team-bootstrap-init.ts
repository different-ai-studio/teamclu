/** Per-team bootstrap once a team is current (no folder needed — ADR-0017): hydrate
 * shortcuts (local cache first, then the Cloud API), load this device's actor
 * id, and refresh the team sync status. (It used to be `useGitReposInit`; it
 * has had nothing to do with git repos for a long time.)
 *
 * STR-11: split out of `hooks/useAppInit.ts`, which exported ten unrelated
 * hooks and one event-name constant from one 647-line file.
 */
import { useEffect } from "react";
import { isTauri } from "@/lib/utils";
import { useDeviceIdentityStore } from "@/stores/device-identity";
import { useShortcutsStore } from "@/stores/shortcuts";
import { useCurrentTeamStore } from "@/stores/current-team";
import { useOssSyncStore } from "@/stores/oss-sync";

export function useTeamBootstrapInit() {
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null);

  useEffect(() => {
    if (!teamId || !isTauri()) return;

    // Hydrate shortcuts: first paint from local cache, then refresh from the Cloud API.
    void (async () => {
      try {
        const store = useShortcutsStore.getState();
        await store.hydrateFromCache();
        await store.loadPersonal();
        await store.loadTeamForCurrentTeam(teamId);
      } catch (err: unknown) {
        console.warn("[App] Failed to load shortcuts (non-critical):", err);
      }
    })();

    void (async () => {
      try {
        await useDeviceIdentityStore.getState().loadCurrentActorId();
      } catch (err: unknown) {
        console.warn("[App] Failed to load current team member identity (non-critical):", err);
      }
    })();

  }, [teamId]);

  // Team sync status. Not gated on a workspace (the status is per team), and no
  // longer on a cloud share-mode flag either — nothing in the product sets that
  // flag, so gating on it meant never reading the status at all.
  //
  // What used to be here as well — a `file-change` listener under
  // `<workspace>/teamclu-team/` that re-read this status on every team file
  // write — is gone. It existed to repaint per-file sync badges, which the
  // daemon stopped exposing (`fileSyncStatusMap` has been `{}` since), and it
  // watched a tree sync retired: team content lives in the team's own
  // `shared/knowledge` now, which that path never pointed at.
  useEffect(() => {
    if (!isTauri()) return;
    void useOssSyncStore.getState().refresh();
  }, [teamId]);
}
