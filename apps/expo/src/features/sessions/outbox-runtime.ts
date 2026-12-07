import { createOutboxDao, type OutboxDao, type OutboxScope, type OutboxSqliteDb } from "./outbox-db";
import { createOutboxSender, type OutboxSender } from "./outbox-sender";
import { syncOutboxFromDao } from "./outbox-store";
import { sendOutboxRowViaRest } from "./session-outbox-publish";
import type { createCloudSessionsApi } from "./cloud-api";

type SessionsApi = ReturnType<typeof createCloudSessionsApi>;

/** Delivered rows are kept this long (the "sent" dot), then pruned. */
export const OUTBOX_DELIVERED_RETENTION_MS = 10 * 60 * 1000;

export type OutboxRuntime = {
  dao: OutboxDao;
  sender: OutboxSender;
  scope: OutboxScope;
};

type Listener = () => void;

let current: OutboxRuntime | null = null;
let generation = 0;
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) listener();
}

/**
 * The app-wide outbox: one sender per signed-in account + team, started once
 * auth is ready (root layout), not per session screen. A message sent just
 * before leaving the screen — or left over from a previous launch — is still
 * delivered, and a row is only ever sent by the account and team that wrote it.
 */
export async function startOutboxRuntime(args: {
  getDb: () => Promise<unknown>;
  scope: OutboxScope;
  api: Pick<SessionsApi, "insertOutgoingMessage">;
  now?: () => number;
  tickMs?: number;
}): Promise<OutboxRuntime | null> {
  stopOutboxRuntime();
  const token = ++generation;
  const now = args.now ?? (() => Date.now());
  const db = await args.getDb();
  if (token !== generation) return null;

  const dao = createOutboxDao(db as OutboxSqliteDb);
  // A previous process may have died mid-send; those rows would never be
  // picked up again. The replay is idempotent on the message id.
  await dao.resetStaleInFlight(args.scope).catch(() => {});
  await dao.pruneDelivered(now() - OUTBOX_DELIVERED_RETENTION_MS).catch(() => {});
  if (token !== generation) return null;

  const sender = createOutboxSender({
    dao,
    scope: args.scope,
    send: (row) => sendOutboxRowViaRest(row, args.api),
    onChange: (messageId) => {
      if (messageId) void syncOutboxFromDao(dao, [messageId]).catch(() => {});
    },
    afterPass: () => dao.pruneDelivered(now() - OUTBOX_DELIVERED_RETENTION_MS),
    now,
    tickMs: args.tickMs,
  });
  current = { dao, sender, scope: args.scope };
  sender.start();
  emit();
  return current;
}

export function stopOutboxRuntime(): void {
  generation += 1;
  if (!current) return;
  current.sender.stop();
  current = null;
  emit();
}

export function getOutboxRuntime(): OutboxRuntime | null {
  return current;
}

export function subscribeOutboxRuntime(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
