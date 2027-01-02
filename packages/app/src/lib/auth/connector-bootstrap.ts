/**
 * Strictly in-memory queue for one-time opaque `connectorBootstrap` grants
 * delivered by `POST /v1/auth/sso/handoff/redeem`.
 *
 * Design: docs/specs/2027-01-01-partner-capability-packs-design.md (§4.5.2–4.5.3)
 *
 * Security invariants:
 * - NEVER persists to localStorage, sessionStorage, IndexedDB, or BroadcastChannel.
 * - NEVER logs or returns raw `grant` values.
 * - Every grant is popped from memory BEFORE awaiting the daemon call so a
 *   failure never leaves a stale secret resident in memory.
 * - Auto-expires after 5 minutes and clears immediately on sign-out.
 */
import {
  isPartnerManagedPack,
  type CapabilityPack,
  type CapabilityPackConnector,
} from "@/lib/backend/cloud-api/capability-packs";
import {
  bootstrapManagedConnectorLogin,
  type ConnectorBootstrapOutcome,
} from "@/lib/daemon/capability-connectors";

export interface ConnectorBootstrapItem {
  connectorKey: string;
  grant: string;
}

export interface ConnectorBootstrapDrainResult {
  succeeded: Array<{ connectorKey: string; packSlug: string; version: string }>;
  failed: Array<{ connectorKey: string; packSlug: string; message: string }>;
}

const GRANT_MEMORY_TTL_MS = 5 * 60 * 1000;

interface StoredGrant {
  grant: string;
  expiresAtMs: number;
}

const pendingGrants = new Map<string, StoredGrant>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Listener errors must never leak or break bootstrap state.
    }
  }
}

function sweepExpired(nowMs: number): void {
  for (const [key, entry] of pendingGrants.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      pendingGrants.delete(key);
    }
  }
}

export function subscribePendingConnectorBootstrap(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function parseConnectorBootstrapList(raw: unknown): ConnectorBootstrapItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectorBootstrapItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const connectorKey = typeof rec.connectorKey === "string" ? rec.connectorKey.trim() : "";
    const grant = typeof rec.grant === "string" ? rec.grant : "";
    if (!connectorKey || !grant) continue;
    out.push({ connectorKey, grant });
  }
  return out;
}

export function setPendingConnectorBootstrap(
  items: readonly ConnectorBootstrapItem[],
  nowMs: number = Date.now(),
): void {
  sweepExpired(nowMs);
  if (!items.length) return;
  const expiresAtMs = nowMs + GRANT_MEMORY_TTL_MS;
  for (const item of items) {
    const key = item.connectorKey.trim();
    if (!key || !item.grant) continue;
    pendingGrants.set(key, { grant: item.grant, expiresAtMs });
  }
  notify();
}

/** Returns ONLY connector keys (never grants). */
export function peekPendingConnectorBootstrapKeys(nowMs: number = Date.now()): string[] {
  sweepExpired(nowMs);
  return [...pendingGrants.keys()];
}

export function clearPendingConnectorBootstrap(): void {
  if (pendingGrants.size === 0) return;
  pendingGrants.clear();
  notify();
}

export async function drainPendingConnectorBootstrap(args: {
  teamId: string;
  packs: readonly CapabilityPack[];
  bootstrapLogin?: (
    connector: CapabilityPackConnector,
    grant: string,
    teamId?: string | null,
  ) => Promise<ConnectorBootstrapOutcome>;
  nowMs?: number;
}): Promise<ConnectorBootstrapDrainResult> {
  const nowMs = args.nowMs ?? Date.now();
  sweepExpired(nowMs);
  const result: ConnectorBootstrapDrainResult = { succeeded: [], failed: [] };
  if (pendingGrants.size === 0) return result;

  const invoke = args.bootstrapLogin ?? bootstrapManagedConnectorLogin;

  // Match pending keys strictly against partner-managed packs with bootstrapLoginArgs.
  const matched: Array<{
    packSlug: string;
    connector: CapabilityPackConnector;
    grant: string;
  }> = [];

  for (const pack of args.packs) {
    if (!isPartnerManagedPack(pack)) continue;
    for (const connector of pack.connectors) {
      if (!connector.bootstrapLoginArgs?.length) continue;
      const stored = pendingGrants.get(connector.key);
      if (!stored) continue;
      // Pop immediately BEFORE awaiting daemon I/O so the grant is never
      // replayed or retained on failure.
      pendingGrants.delete(connector.key);
      matched.push({ packSlug: pack.slug, connector, grant: stored.grant });
    }
  }

  if (matched.length > 0) notify();

  for (const item of matched) {
    try {
      const outcome = await invoke(item.connector, item.grant, args.teamId);
      result.succeeded.push({
        connectorKey: item.connector.key,
        packSlug: item.packSlug,
        version: outcome.version,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      // Never echo the raw grant even if an error message accidentally included it.
      const scrubbed = rawMessage.split(item.grant).join("[redacted]");
      result.failed.push({
        connectorKey: item.connector.key,
        packSlug: item.packSlug,
        message: scrubbed,
      });
    }
  }

  return result;
}
