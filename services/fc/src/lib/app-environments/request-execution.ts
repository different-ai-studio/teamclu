import type { AgentAccessLevel } from "../agent-access-policy.js";
import { isBindingRevision } from "./access.js";
import type { createFcReconciler } from "./fc-reconcile.js";
import { uuid } from "./inventory.js";

const ids = ["teamId", "appId", "environmentId", "requestId", "executionId",
  "userId", "agentId", "sessionId"] as const;
export type Binding = Record<typeof ids[number], string> & {
  deviceId: string;
  hostGenerationId: string;
  generation: string;
  attempt: number;
  digest: string;
};

export type PromotionCheck = {
  assignment: Binding;
  runtime: Binding;
  now: number;
  sessionExpiresAt: number | null;
  executionExpiresAt: number;
  approvalExpiresAt: number | null;
  authority: "approver" | "publisher" | null;
  access: AgentAccessLevel | "owner" | "view" | null;
  reachable: boolean;
  active: boolean;
  action: string;
  allowedActions: readonly string[];
};

/**
 * Internal preflight only. The reader must independently authenticate the
 * invocation (including its action), lock and recheck the active assignment,
 * target baseline, current human authority and effective share. A bearer and
 * work-session membership alone cannot supply runtime proof.
 * A deadline is not a capability: recheck in the fenced write transaction.
 */
export async function promotionDeadline(readVerified: () => Promise<PromotionCheck | null>): Promise<number | null> {
  try {
    const check = await readVerified();
    if (!check || check.active !== true || check.reachable !== true ||
        !["owner", "prompt", "admin"].includes(check.access) ||
        !["context", "merge", "deploy", "verify"].includes(check.action) ||
        !Array.isArray(check.allowedActions) || !check.allowedActions.includes(check.action)) return null;

    const { assignment: a, runtime: r } = check;
    if (!ids.every(k => typeof a[k] === "string" && uuid.test(a[k]) && a[k] === r[k]) ||
        !a.deviceId.trim() || a.deviceId !== r.deviceId ||
        !a.hostGenerationId.trim() || a.hostGenerationId !== r.hostGenerationId ||
        !isBindingRevision(a.generation) || a.generation === "0" || a.generation !== r.generation ||
        !Number.isSafeInteger(a.attempt) || a.attempt < 1 || a.attempt !== r.attempt ||
        !/^[a-f0-9]{64}$/.test(a.digest) || a.digest !== r.digest) return null;

    const { now, sessionExpiresAt, executionExpiresAt, approvalExpiresAt } = check;
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(sessionExpiresAt) ||
        !Number.isSafeInteger(executionExpiresAt)) return null;
    const end = Math.min(sessionExpiresAt, executionExpiresAt);
    if (now >= end) return null;
    if (check.authority === "publisher" && approvalExpiresAt === null) return end;
    if (check.authority === "approver" && Number.isSafeInteger(approvalExpiresAt) &&
        now < approvalExpiresAt) return Math.min(end, approvalExpiresAt);
    return null;
  } catch {
    return null;
  }
}

type Receipts = {
  fc: Awaited<ReturnType<ReturnType<typeof createFcReconciler>["reconcileFcOperation"]>>;
  merge: "committed" | "not_started" | "unknown";
  migration: "committed" | "not_started" | "unknown";
  baseline: "attributed" | "drift" | "unknown";
  revoked: boolean;
  drained: boolean;
};

type Recovery = { state: "hold" | "review" | "record_commit" }
  | { state: "await_user"; skipMerge: boolean; skipMigration: boolean };

/** Read the original fenced FC reconciliation and this request's verified
 * Forge and migration receipts. Recording a switch never completes Cron or
 * issues a retry. A new attempt still needs explicit selection and authority. */
export async function promotionRecovery(readReceipts: () => Promise<Receipts>): Promise<Recovery> {
  try {
    const r = await readReceipts();
    if (r.fc === "committed") return { state: "record_commit" };
    if (r.fc !== "failed" || r.revoked !== true || r.drained !== true ||
        !["committed", "not_started"].includes(r.merge) ||
        !["committed", "not_started"].includes(r.migration)) return { state: "hold" };
    if (r.baseline === "drift") return { state: "review" };
    if (r.baseline === "attributed") {
      return { state: "await_user", skipMerge: r.merge === "committed", skipMigration: r.migration === "committed" };
    }
  } catch {
    // An unavailable ledger cannot prove absence of a write.
  }
  return { state: "hold" };
}
