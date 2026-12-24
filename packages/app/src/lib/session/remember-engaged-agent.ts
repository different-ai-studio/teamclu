import { appStoragePrefix } from "@/lib/config/build-config";
import type { AttachedAgent } from "@/packages/ai/prompt-input-insert-hooks";

const STORAGE_KEY = `${appStoragePrefix}-last-engaged-agent`;
const MAX_SESSIONS = 80;

type Entry = { id: string; displayName: string; at: number };

export type RosterAgent = {
  isAgent: boolean;
  actorId: string;
  displayName: string;
};

function readAll(): Record<string, Entry> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Entry> = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const row = value as Partial<Entry>;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!sessionId || !id) continue;
      out[sessionId] = {
        id,
        displayName: typeof row.displayName === "string" ? row.displayName : "",
        at: typeof row.at === "number" ? row.at : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, Entry>): void {
  const entries = Object.entries(map)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_SESSIONS);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Private mode or a full disk. The pill still works until the next restart.
  }
}

/**
 * Remember the agent the user last addressed in this session.
 * Solo auto-pills carry no choice, and clearing the pill does not forget the
 * last address — restart should put that agent back.
 */
export function rememberEngagedAgent(
  sessionId: string,
  agent: AttachedAgent | null | undefined,
): void {
  const id = agent?.id?.trim() ?? "";
  if (!sessionId || !id || agent?.auto) return;
  const map = readAll();
  map[sessionId] = {
    id,
    displayName: agent?.displayName?.trim() || "AI",
    at: Date.now(),
  };
  writeAll(map);
}

export function loadRememberedEngagedAgent(sessionId: string): Entry | null {
  if (!sessionId) return null;
  return readAll()[sessionId] ?? null;
}

/** The remembered agent, if they are still in this session's roster. */
export function rememberedAgentOnRoster(
  sessionId: string,
  roster: readonly RosterAgent[],
): AttachedAgent | null {
  const remembered = loadRememberedEngagedAgent(sessionId);
  if (!remembered) return null;
  const match = roster.find((p) => p.isAgent && p.actorId === remembered.id);
  if (!match) return null;
  return {
    id: match.actorId,
    displayName: match.displayName.trim() || remembered.displayName || "AI",
  };
}
