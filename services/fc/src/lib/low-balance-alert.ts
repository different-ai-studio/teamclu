/**
 * Deliver the team low-balance alert to owners and admins (#2656).
 *
 * The gateway claims the episode when the wallet crosses below the threshold
 * and holds a pending flag until this drain acks it. Ordinary members never
 * receive the hint: the recipient list is owner/admin only.
 *
 * The MQTT payload is a hint, not a chat message — same shape as `app.access`.
 * Desktop clients that know the type show the prompt; older clients ignore
 * unknown inbox types.
 */

export type LowBalanceAlertClaim = {
  teamId: string;
  balanceCredits: number;
  thresholdCredits: number;
};

export type LowBalanceAlertDeps = {
  claim: () => Promise<LowBalanceAlertClaim[]>;
  ack: (teamIds: string[]) => Promise<unknown>;
  release: (teamIds: string[]) => Promise<unknown>;
  adminUserIds: (teamId: string) => Promise<string[]>;
  publish: ((topic: string, body: string) => Promise<void>) | null;
  now?: () => number;
};

export function lowBalanceInboxPayload(input: {
  teamId: string;
  balanceCredits: number;
  thresholdCredits: number;
  ts: number;
}): string {
  return JSON.stringify({
    v: 2,
    type: "credits.low_balance",
    team_id: input.teamId,
    balance_credits: input.balanceCredits,
    threshold_credits: input.thresholdCredits,
    ts: input.ts,
  });
}

export async function deliverLowBalanceAlert(
  claim: LowBalanceAlertClaim,
  deps: Pick<LowBalanceAlertDeps, "adminUserIds" | "publish" | "now">,
): Promise<{ recipients: number; sent: number }> {
  const userIds = [...new Set((await deps.adminUserIds(claim.teamId)).filter(Boolean))];
  if (userIds.length === 0 || !deps.publish) {
    return { recipients: userIds.length, sent: 0 };
  }
  const body = lowBalanceInboxPayload({
    teamId: claim.teamId,
    balanceCredits: claim.balanceCredits,
    thresholdCredits: claim.thresholdCredits,
    ts: (deps.now ?? Date.now)(),
  });
  const results = await Promise.allSettled(
    userIds.map((userId) => deps.publish!(`inbox/${userId}`, body)),
  );
  const sent = results.filter((r) => r.status === "fulfilled").length;
  return { recipients: userIds.length, sent };
}

export async function drainLowBalanceAlerts(deps: LowBalanceAlertDeps): Promise<{
  claimed: number;
  delivered: number;
  released: number;
}> {
  const claims = await deps.claim();
  if (claims.length === 0) return { claimed: 0, delivered: 0, released: 0 };

  const acked: string[] = [];
  const released: string[] = [];
  for (const claim of claims) {
    try {
      const result = await deliverLowBalanceAlert(claim, deps);
      // No MQTT publisher: keep the claim leased so a later drain with a
      // broker can still deliver. Ack only after a publish attempt, or when
      // the team has no owner/admin to tell.
      if (!deps.publish && result.recipients > 0) {
        released.push(claim.teamId);
        continue;
      }
      acked.push(claim.teamId);
    } catch (err) {
      console.error("[credits] low-balance alert delivery failed", {
        teamId: claim.teamId,
        error: String(err),
      });
      released.push(claim.teamId);
    }
  }
  if (acked.length > 0) await deps.ack(acked);
  if (released.length > 0) await deps.release(released);
  return { claimed: claims.length, delivered: acked.length, released: released.length };
}
