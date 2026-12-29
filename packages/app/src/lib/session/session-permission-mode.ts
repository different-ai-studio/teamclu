import { useSyncExternalStore } from "react";
import { appStoragePrefix } from "@/lib/config/build-config";
import { useSessionListStore } from "@/stores/session-list-store";

export type SessionPermissionMode = "default" | "fullAccess";

const STORAGE_KEY = `${appStoragePrefix}-session-permission-modes`;
const DEFAULT_MODE_STORAGE_KEY = `${appStoragePrefix}-default-session-permission-mode`;
const CHANGE_EVENT = `${appStoragePrefix}-session-permission-modes-changed`;
const MAX_ENTRIES = 200;

/**
 * Unattended origins have nobody to answer permission cards. Channel
 * (gateway) and cron sessions therefore default to full access — same policy
 * the daemon applies via `PermissionPolicy::Full`.
 */
export function isUnattendedSessionSource(source?: string | null): boolean {
  return source === "gateway" || source === "cron";
}

type StoredPayload = {
  order: string[];
  /** Explicit fullAccess choices (and legacy seeded entries). */
  fullAccess: Record<string, true>;
  /**
   * Explicit 默认权限 (ask) choices — recorded for any session, attended or
   * not. Wins over both the unattended source default and the configurable
   * global default, so an explicit ask sticks even when the global default is
   * fullAccess.
   */
  forceDefault: Record<string, true>;
};

function emptyPayload(): StoredPayload {
  return { order: [], fullAccess: {}, forceDefault: {} };
}

function readPayload(): StoredPayload {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyPayload();
    const parsed = JSON.parse(raw) as Partial<StoredPayload>;
    if (!parsed || typeof parsed !== "object") return emptyPayload();
    return {
      order: Array.isArray(parsed.order)
        ? parsed.order.filter((id): id is string => typeof id === "string")
        : [],
      fullAccess:
        parsed.fullAccess && typeof parsed.fullAccess === "object"
          ? parsed.fullAccess
          : {},
      forceDefault:
        parsed.forceDefault && typeof parsed.forceDefault === "object"
          ? parsed.forceDefault
          : {},
    };
  } catch {
    return emptyPayload();
  }
}

function writePayload(payload: StoredPayload): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
    }
  } catch {
    // localStorage unavailable
  }
}

function touchOrder(payload: StoredPayload, id: string): void {
  payload.order = payload.order.filter((s) => s !== id);
  payload.order.push(id);
  while (payload.order.length > MAX_ENTRIES) {
    const oldest = payload.order.shift();
    if (!oldest) continue;
    delete payload.fullAccess[oldest];
    delete payload.forceDefault[oldest];
  }
}

function lookupSessionSource(sessionId: string): string | null {
  const rows = useSessionListStore.getState().rows;
  if (!rows?.length) return null;
  return rows.find((r) => r.id === sessionId)?.source ?? null;
}

export function subscribeSessionPermissionModes(cb: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const handler = () => cb();
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}

/**
 * Global default permission mode — configurable in Settings (询问 / 完全访问).
 * A plain localStorage preference (ADR-0012): last-writer-wins across windows
 * is fine, the user just picks again.
 */
export function getSessionDefaultPermissionMode(): SessionPermissionMode {
  try {
    const raw = localStorage.getItem(DEFAULT_MODE_STORAGE_KEY);
    if (raw === "fullAccess") return "fullAccess";
  } catch {
    // localStorage unavailable
  }
  return "default";
}

export function setSessionDefaultPermissionMode(mode: SessionPermissionMode): void {
  try {
    localStorage.setItem(DEFAULT_MODE_STORAGE_KEY, mode);
  } catch {
    // localStorage unavailable
  }
  // Same event as per-session changes: resolved per-session modes shift with
  // the new fallback, so every subscriber re-reads.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  }
}

export function useSessionDefaultPermissionMode(): SessionPermissionMode {
  return useSyncExternalStore(
    subscribeSessionPermissionModes,
    getSessionDefaultPermissionMode,
    () => "default",
  );
}

export function getSessionPermissionMode(
  sessionId: string,
  sourceHint?: string | null,
): SessionPermissionMode {
  const id = sessionId.trim();
  if (!id) return "default";
  const { fullAccess, forceDefault } = readPayload();
  if (forceDefault[id]) return "default";
  if (fullAccess[id]) return "fullAccess";
  const source = sourceHint ?? lookupSessionSource(id);
  if (isUnattendedSessionSource(source)) return "fullAccess";
  return getSessionDefaultPermissionMode();
}

/** True when the user picked a mode for this session explicitly. */
export function hasExplicitSessionPermissionMode(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const { fullAccess, forceDefault } = readPayload();
  return Boolean(fullAccess[id] || forceDefault[id]);
}

/** A session row we know is not a channel or cron session. Unknown rows are excluded. */
export function isKnownInteractiveSession(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const row = useSessionListStore.getState().rows?.find((item) => item.id === id);
  if (!row) return false;
  return !isUnattendedSessionSource(row.source);
}

export function setSessionPermissionMode(
  sessionId: string,
  mode: SessionPermissionMode,
): void {
  const id = sessionId.trim();
  if (!id) return;

  const payload = readPayload();

  if (mode === "fullAccess") {
    delete payload.forceDefault[id];
    payload.fullAccess[id] = true;
  } else {
    delete payload.fullAccess[id];
    payload.forceDefault[id] = true;
  }
  touchOrder(payload, id);

  writePayload(payload);
}

/**
 * The mode to send along with a message that mentions an agent, or null when
 * this client has none to give.
 *
 * A mention can start the agent on its own machine before our runtimeStart
 * arrives, so the choice has to travel on the message, like the model does.
 * Sending also fixes the shown mode on the session: a later change of the
 * device default must not move a session that already ran with it. A channel
 * or cron session sends nothing unless the user picked a mode for it; the
 * daemon has its own rule for those.
 *
 * A session missing from the loaded list (an older page, opened from search or
 * a notification) may still be a channel or cron one, so it is neither pinned
 * nor sent an ask: only full access travels, which cannot tighten an
 * unattended session.
 */
export function permissionModeForOutgoingMention(
  sessionId: string,
  options?: { newInteractiveSession?: boolean },
): SessionPermissionMode | null {
  const id = sessionId.trim();
  if (!id) return null;
  if (hasExplicitSessionPermissionMode(id)) return getSessionPermissionMode(id);
  const row = useSessionListStore.getState().rows?.find((item) => item.id === id);
  if (row && isUnattendedSessionSource(row.source)) return null;
  if (row || options?.newInteractiveSession) {
    setSessionPermissionMode(id, getSessionPermissionMode(id));
    return getSessionPermissionMode(id);
  }
  return getSessionPermissionMode(id) === "fullAccess" ? "fullAccess" : null;
}

export function useSessionPermissionMode(
  sessionId: string | null,
): SessionPermissionMode {
  const source = useSessionListStore((s) =>
    sessionId
      ? (s.rows.find((r) => r.id === sessionId)?.source ?? null)
      : null,
  );
  return useSyncExternalStore(
    subscribeSessionPermissionModes,
    () => (sessionId ? getSessionPermissionMode(sessionId, source) : "default"),
    () => "default",
  );
}

/** Test helper */
export function resetSessionPermissionModesForTests(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(DEFAULT_MODE_STORAGE_KEY);
  } catch {
    // ignore
  }
}
