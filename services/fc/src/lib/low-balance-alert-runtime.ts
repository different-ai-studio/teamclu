import { aiGateway, aiGatewayConfigured } from "./ai-gateway.js";
import { drainLowBalanceAlerts } from "./low-balance-alert.js";
import { pushDeps } from "./push-deps.js";
import { createServiceRoleClient } from "./supabase.js";

const DRAIN_INTERVAL_MS = 15_000;

async function adminUserIds(teamId: string): Promise<string[]> {
  const sb = createServiceRoleClient();
  const { data, error } = await sb.rpc("team_owner_admin_user_ids", { p_team_id: teamId });
  if (error) throw error;
  return (data ?? [])
    .map((row: { user_id?: string | null } | string) =>
      typeof row === "string" ? row : row?.user_id,
    )
    .filter((id: string | null | undefined): id is string => typeof id === "string" && id.length > 0);
}

export async function drainLowBalanceAlertsOnce(): Promise<void> {
  if (!aiGatewayConfigured()) return;
  const mqtt = pushDeps().mqtt;
  await drainLowBalanceAlerts({
    claim: async () => {
      const body = await aiGateway.claimLowBalanceAlerts();
      return Array.isArray(body?.items) ? body.items : [];
    },
    ack: (teamIds) => aiGateway.ackLowBalanceAlerts(teamIds),
    release: (teamIds) => aiGateway.releaseLowBalanceAlerts(teamIds),
    adminUserIds,
    publish: mqtt ? (topic, body) => mqtt.publish(topic, body) : null,
  });
}

export function startLowBalanceAlertDrain(): void {
  if (!aiGatewayConfigured()) return;
  const tick = () => {
    drainLowBalanceAlertsOnce().catch((err) => {
      console.error("[credits] low-balance alert drain failed", err);
    });
  };
  setInterval(tick, DRAIN_INTERVAL_MS).unref();
  tick();
}
