import * as React from "react";
import { useTranslation } from "react-i18next";
import { teamModelDisplayLabelForId } from "@/lib/agent/team-model-label";
import { getBackend } from "@/lib/backend";
import { useRuntimeStateStore } from "@/stores/runtime-state-store";
import { loadActorsByIds, upsertActorsBatch } from "@/lib/cache/local-cache";
import { isTauri } from "@/lib/utils";

const actorDisplayNameCache = new Map<string, string>();
const inflightLookups = new Map<string, Promise<string | null>>();

/** Bumps when `primeActorDisplayNames` writes, so mounted hooks re-read the Map. */
let displayNameCacheVersion = 0;
const displayNameCacheListeners = new Set<() => void>();

function subscribeDisplayNameCache(onStoreChange: () => void): () => void {
  displayNameCacheListeners.add(onStoreChange);
  return () => {
    displayNameCacheListeners.delete(onStoreChange);
  };
}

function getDisplayNameCacheVersion(): number {
  return displayNameCacheVersion;
}

/**
 * Seed / overwrite display names from a session-scoped source (e.g. `/roster`).
 * Needed for personal agents that `actor_directory` hides from non-owners.
 */
export function primeActorDisplayNames(
  entries: ReadonlyArray<{ id: string; name: string }>,
): void {
  let changed = false;
  for (const entry of entries) {
    const name = entry.name.trim();
    if (!entry.id || !name) continue;
    if (actorDisplayNameCache.get(entry.id) === name) continue;
    actorDisplayNameCache.set(entry.id, name);
    changed = true;
  }
  if (!changed) return;
  displayNameCacheVersion += 1;
  for (const listener of displayNameCacheListeners) listener();
}

function rememberDisplayName(actorId: string, name: string): void {
  if (actorDisplayNameCache.get(actorId) === name) return;
  actorDisplayNameCache.set(actorId, name);
}

async function lookupActorDisplayName(actorId: string): Promise<string | null> {
  // 1. Memory cache hit — instant
  const cached = actorDisplayNameCache.get(actorId);
  if (cached) return cached;

  const inflight = inflightLookups.get(actorId);
  if (inflight) return inflight;

  const p = (async () => {
    // 2. Local libsql cache hit — fast (Tauri only)
    if (isTauri()) {
      const local = await loadActorsByIds([actorId]);
      if (local.length > 0 && local[0].displayName) {
        rememberDisplayName(actorId, local[0].displayName);
        return local[0].displayName;
      }
    }

    // 3. Directory fallback — upsert result into local cache
    const row = await getBackend().actors.getActorDirectoryEntry(actorId);
    if (!row) return null;
    const name = row.display_name ?? null;
    if (name) {
      rememberDisplayName(actorId, name);
      // Back-fill the local cache so next lookup hits tier 2
      if (isTauri()) {
        void upsertActorsBatch([{
          id: row.id,
          teamId: row.team_id,
          actorType: row.actor_type ?? "member",
          displayName: name,
          avatarUrl: row.avatar_url ?? null,
          memberStatus: row.member_status ?? null,
          agentStatus: row.agent_status ?? null,
          metadataJson: null,
          createdAt: row.created_at ?? new Date().toISOString(),
          updatedAt: row.updated_at ?? new Date().toISOString(),
          deletedAt: null,
          syncedAt: new Date().toISOString(),
        }]).catch((e) => console.warn("[actor-display-name] cache upsert:", e));
      }
    }
    return name;
  })();
  inflightLookups.set(actorId, p);
  try {
    return await p;
  } finally {
    inflightLookups.delete(actorId);
  }
}

export function useActorDisplayName(actorId: string | undefined | null): string {
  // Re-render when session roster (or anything else) primes the shared Map.
  React.useSyncExternalStore(
    subscribeDisplayNameCache,
    getDisplayNameCacheVersion,
    getDisplayNameCacheVersion,
  );
  const [name, setName] = React.useState<string | null>(() =>
    actorId ? actorDisplayNameCache.get(actorId) ?? null : null,
  );
  React.useEffect(() => {
    if (!actorId || name) return;
    let cancelled = false;
    void lookupActorDisplayName(actorId)
      .then((resolved) => {
        if (!cancelled && resolved) setName(resolved);
      })
      .catch((e) => {
        // Backend unavailable (e.g. cloud API not configured) — keep the
        // fallback display name instead of leaking an unhandled rejection.
        console.warn("[actor-display-name] lookup failed:", e);
      });
    return () => {
      cancelled = true;
    };
  }, [actorId, name]);
  if (!actorId) return "";
  return actorDisplayNameCache.get(actorId) ?? name ?? actorId.slice(0, 8);
}

/** Find the current model an agent is using by matching daemonActorId
 * (== actor_id by daemon convention) against runtime-state-store entries.
 * Returns "" when no runtime is known for this actor. */
export function useAgentModelByActor(actorId: string | undefined | null): string {
  const byRuntimeId = useRuntimeStateStore((s) => s.byRuntimeId);
  const { i18n } = useTranslation();
  const language = i18n?.language;
  return React.useMemo(() => {
    if (!actorId) return "";
    for (const entry of Object.values(byRuntimeId)) {
      if (entry.daemonActorId === actorId) {
        const raw = entry.info.currentModel ?? "";
        if (!raw) return "";
        return teamModelDisplayLabelForId(raw) ?? raw;
      }
    }
    return "";
  }, [actorId, byRuntimeId, language]);
}
