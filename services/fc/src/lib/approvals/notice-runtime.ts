import { fanoutMessage } from "../push-dispatch.js";
import { pushDeps } from "../push-deps.js";
import { createServiceRoleClient } from "../supabase.js";
import { deliverDueApprovalNotices } from "./store.js";

const INTERVAL_MS = 30_000;

/**
 * Announce approvals that ended with nobody there (expired, timed out, voided)
 * and decisions whose own announcement did not get through.
 * Safe on every replica — the database leases each notice to one of them.
 */
export function startApprovalNotices(): void {
  let running = false;
  const tick = async () => {
    if (running || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;
    running = true;
    try {
      await deliverDueApprovalNotices({
        supabase: null,
        serviceRoleClient: async () => createServiceRoleClient(),
        currentUserId: async () => null,
        fanoutMessage: (row) => fanoutMessage(row, pushDeps()),
      });
    } catch (err) {
      console.error("[approvals] due notices failed", err);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), INTERVAL_MS).unref();
  void tick();
}
