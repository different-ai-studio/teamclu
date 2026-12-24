import type { Queryable, Sql } from "./db.js";
import { periodStart, type Period } from "./period.js";

/**
 * UI「积分」vs stored credits. Must stay aligned with
 * `packages/app/src/lib/ui/credit-points.ts`: changing one without the other
 * makes the 1000-point alert fire at the wrong wallet size.
 */
export const CREDITS_PER_POINT = 100_000;
/** Default low-balance alert, in UI points (#2656). */
export const DEFAULT_LOW_BALANCE_POINTS = 1000;
export const DEFAULT_LOW_BALANCE_CREDITS = DEFAULT_LOW_BALANCE_POINTS * CREDITS_PER_POINT;

export type LowBalanceTransition = "claim" | "reset" | "none";

/**
 * One alert per downward crossing. Staying below the threshold does nothing;
 * recovering to the threshold (or above) ends the episode so a later drop
 * can alert again. A team that is already below at deploy time never
 * "crosses", so it is not retroactively notified.
 */
export function lowBalanceTransition(
  previousCredits: number,
  nextCredits: number,
  thresholdCredits: number,
  alreadyAlerted: boolean,
): LowBalanceTransition {
  if (nextCredits >= thresholdCredits) return alreadyAlerted ? "reset" : "none";
  if (previousCredits >= thresholdCredits && nextCredits < thresholdCredits && !alreadyAlerted) {
    return "claim";
  }
  return "none";
}

async function thresholdCreditsFor(tx: Queryable, teamId: string): Promise<number> {
  const [row] = await tx<{ low_balance_credits: string | null }[]>`
    select low_balance_credits::text as low_balance_credits
      from amux.team_credit_settings
     where team_id = ${teamId}::uuid`;
  if (row?.low_balance_credits == null) return DEFAULT_LOW_BALANCE_CREDITS;
  const n = Number(row.low_balance_credits);
  return Number.isFinite(n) ? n : DEFAULT_LOW_BALANCE_CREDITS;
}

async function syncLowBalanceAlert(
  tx: Queryable,
  teamId: string,
  previousCredits: number,
  nextCredits: number,
): Promise<void> {
  const [flag] = await tx<{ low_balance_alerted: boolean }[]>`
    select low_balance_alerted from amux.team_credit_balance
     where team_id = ${teamId}::uuid`;
  const threshold = await thresholdCreditsFor(tx, teamId);
  const transition = lowBalanceTransition(
    previousCredits,
    nextCredits,
    threshold,
    flag?.low_balance_alerted === true,
  );
  if (transition === "claim") {
    await tx`
      update amux.team_credit_balance
         set low_balance_alerted = true,
             low_balance_alert_pending = true,
             low_balance_alert_claimed_at = null
       where team_id = ${teamId}::uuid
         and low_balance_alerted = false`;
  } else if (transition === "reset") {
    await tx`
      update amux.team_credit_balance
         set low_balance_alerted = false,
             low_balance_alert_pending = false,
             low_balance_alert_claimed_at = null
       where team_id = ${teamId}::uuid`;
  }
}

/** Settlement must not fail if the alert columns are not migrated yet. */
async function syncLowBalanceAlertSafe(
  tx: Queryable,
  teamId: string,
  previousCredits: number,
  nextCredits: number,
): Promise<void> {
  try {
    await syncLowBalanceAlert(tx, teamId, previousCredits, nextCredits);
  } catch (err) {
    if ((err as { code?: string })?.code === "42703") return;
    throw err;
  }
}

/**
 * Credits enforcement: reserve before the upstream call, settle after it.
 *
 * The naive shape — check the balance, call upstream, subtract — overspends
 * under concurrency: N simultaneous requests all read a healthy balance and
 * each spends it. Agent traffic is concurrent by construction (parallel tool
 * calls), so that is the common case rather than an edge case.
 *
 * A reservation closes the window. The row lock is held for the length of a
 * couple of statements, never across the upstream call, which can run for
 * minutes.
 */

export type ReserveInput = {
  teamId: string;
  actorId: string;
  actorType: string;
  /** Conservative upper bound on what this request can cost. */
  holdCredits: number;
  /** How long the hold survives if the request never settles. */
  ttlMs?: number;
};

export type ReserveResult =
  | { ok: true; reservationId: string }
  | { ok: false; code: "insufficient_credits" | "quota_exceeded"; message: string };

const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Take a hold against the team balance and the member's period quota.
 *
 * `for update` on the single balance row is what serialises concurrent
 * requests. Everything inside the transaction is bounded work; the upstream
 * call happens after it commits.
 */
/**
 * The signup grant, applied inside a caller's transaction.
 *
 * Mirrors `topUp` rather than calling it, because `topUp` opens its own
 * transaction and this has to run inside the one already holding the balance
 * row. Concurrency is handled by the same unique index: two first requests for
 * one team both reach the insert, one wins, and the loser's `do nothing` blocks
 * until the winner commits and then reads the committed balance.
 */
async function grantSignupInTx(tx: Queryable, teamId: string): Promise<void> {
  try {
    const inserted = await tx<{ id: string }[]>`
      insert into amux.credit_ledger
        (team_id, kind, amount_credits, idempotency_key, note)
      values
        (${teamId}::uuid, 'grant', ${SIGNUP_GRANT_CREDITS},
         ${`signup_grant:${teamId}`}, 'signup grant (first use)')
      on conflict (team_id, idempotency_key) where idempotency_key is not null
        do nothing
      returning id`;
    if (inserted.length === 0) return; // already granted; balance is authoritative

    const [before] = await tx<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance
       where team_id = ${teamId}::uuid
         for update`;
    const previous = before ? Number(before.balance_credits) : 0;
    const [after] = await tx<{ balance_credits: string }[]>`
      insert into amux.team_credit_balance (team_id, balance_credits)
      values (${teamId}::uuid, ${SIGNUP_GRANT_CREDITS})
      on conflict (team_id) do update
        set balance_credits = amux.team_credit_balance.balance_credits + ${SIGNUP_GRANT_CREDITS},
            updated_at = now()
      returning balance_credits`;
    const next = after ? Number(after.balance_credits) : previous + SIGNUP_GRANT_CREDITS;
    await syncLowBalanceAlertSafe(tx, teamId, previous, next);
  } catch (err) {
    // The team vanished between the membership check and here. Fall through
    // with no balance, which reads as `insufficient_credits` — refusing to
    // serve a deleted team is right, and 500ing on it is not.
    if ((err as { code?: string })?.code === "23503") return;
    throw err;
  }
}

export async function reserve(sql: Sql, input: ReserveInput): Promise<ReserveResult> {
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  return sql.begin(async (tx) => {
    let [balanceRow] = await tx<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance
       where team_id = ${input.teamId}::uuid
         for update`;

    // No row at all means this team has never been credited — `topUp` upserts
    // the balance, so the row's absence is exactly "no ledger entry ever".
    // Grant on first contact rather than making team creation call us: that
    // would add a failure mode (team created, grant call lost, team stuck at
    // zero) for a service that has no business being on the signup path.
    //
    // A team that SPENT down to zero has a row, so it is never re-granted, and
    // the `signup_grant:<team_id>` key is the same one the backfill uses — the
    // two cannot double-grant each other.
    if (!balanceRow) {
      await grantSignupInTx(tx, input.teamId);
      [balanceRow] = await tx<{ balance_credits: string }[]>`
        select balance_credits from amux.team_credit_balance
         where team_id = ${input.teamId}::uuid
           for update`;
    }

    const balance = balanceRow ? Number(balanceRow.balance_credits) : 0;

    const [heldRow] = await tx<{ held: string }[]>`
      select coalesce(sum(amount_credits), 0)::text as held
        from amux.credit_reservation
       where team_id = ${input.teamId}::uuid and state = 'held'`;
    const held = Number(heldRow?.held ?? 0);

    if (balance - held < input.holdCredits) {
      return {
        ok: false as const,
        code: "insufficient_credits" as const,
        message: "the team's credit balance is exhausted",
      };
    }

    const quota = await resolveQuota(tx, input.teamId, input.actorId, input.actorType);
    if (quota) {
      const [usedRow] = await tx<{ used: string }[]>`
        select coalesce(sum(credits), 0)::text as used
          from amux.ai_usage_logs
         where team_id = ${input.teamId}::uuid
           and actor_id = ${input.actorId}::uuid
           and created_at >= ${quota.since}`;
      const [actorHeldRow] = await tx<{ held: string }[]>`
        select coalesce(sum(amount_credits), 0)::text as held
          from amux.credit_reservation
         where team_id = ${input.teamId}::uuid
           and actor_id = ${input.actorId}::uuid
           and state = 'held'`;
      const projected =
        Number(usedRow?.used ?? 0) + Number(actorHeldRow?.held ?? 0) + input.holdCredits;
      if (projected > quota.limit) {
        return {
          ok: false as const,
          code: "quota_exceeded" as const,
          message: `this member's ${quota.period} limit is used up`,
        };
      }
    }

    const [row] = await tx<{ id: string }[]>`
      insert into amux.credit_reservation
        (team_id, actor_id, amount_credits, expires_at)
      values
        (${input.teamId}::uuid, ${input.actorId}::uuid, ${input.holdCredits},
         now() + ${`${Math.ceil(ttl / 1000)} seconds`}::interval)
      returning id`;
    return { ok: true as const, reservationId: row.id };
  });
}

/**
 * The member's limit for the current period, or `null` when unlimited.
 *
 * An `agent` actor with no explicit row is deliberately unlimited: cron and
 * unattended agents run with nobody watching, so stalling one on a limit
 * nobody is awake to raise turns a spend cap into an outage.
 */
async function resolveQuota(
  tx: Queryable,
  teamId: string,
  actorId: string,
  actorType: string,
): Promise<{ limit: number; period: Period; since: Date } | null> {
  const [settings] = await tx<{ period: Period; default_limit_credits: string | null }[]>`
    select period, default_limit_credits from amux.team_credit_settings
     where team_id = ${teamId}::uuid`;
  const period: Period = settings?.period ?? "month";

  const [row] = await tx<{ limit_credits: string | null }[]>`
    select limit_credits from amux.member_credit_quota
     where team_id = ${teamId}::uuid and actor_id = ${actorId}::uuid`;

  let limit: number | null;
  if (row) {
    limit = row.limit_credits === null ? null : Number(row.limit_credits);
  } else if (actorType === "agent") {
    return null;
  } else {
    limit =
      settings?.default_limit_credits === null || settings?.default_limit_credits === undefined
        ? null
        : Number(settings.default_limit_credits);
  }
  if (limit === null) return null;
  return { limit, period, since: periodStart(period) };
}

export type SettleInput = {
  reservationId: string | null;
  teamId: string;
  actorId: string | null;
  credits: number;
  usageLogId: string;
};

/**
 * Charge the actual cost, release the hold, and record it in the ledger — all
 * in one transaction so the balance and the ledger can never disagree.
 */
export async function settle(sql: Sql, input: SettleInput): Promise<void> {
  await sql.begin(async (tx) => {
    if (input.credits > 0) {
      const [before] = await tx<{ balance_credits: string }[]>`
        select balance_credits from amux.team_credit_balance
         where team_id = ${input.teamId}::uuid
           for update`;
      const previous = before ? Number(before.balance_credits) : 0;
      const [after] = await tx<{ balance_credits: string }[]>`
        insert into amux.team_credit_balance (team_id, balance_credits)
        values (${input.teamId}::uuid, ${-input.credits})
        on conflict (team_id) do update
          set balance_credits = amux.team_credit_balance.balance_credits - ${input.credits},
              updated_at = now()
        returning balance_credits`;
      await tx`
        insert into amux.credit_ledger
          (team_id, actor_id, kind, amount_credits, usage_log_id)
        values
          (${input.teamId}::uuid, ${input.actorId}::uuid, 'usage',
           ${-input.credits}, ${input.usageLogId}::uuid)`;
      const next = after ? Number(after.balance_credits) : previous - input.credits;
      await syncLowBalanceAlertSafe(tx, input.teamId, previous, next);
    }
    if (input.reservationId) {
      await tx`
        update amux.credit_reservation set state = 'settled'
         where id = ${input.reservationId}::uuid and state = 'held'`;
    }
  });
}

/**
 * Drop a hold whose request never produced a charge: the upstream refused it,
 * or the usage row could not be written. NOT a client that hung up — that
 * request ran, and is settled like any other.
 */
export async function release(sql: Sql, reservationId: string | null): Promise<void> {
  if (!reservationId) return;
  await sql`
    update amux.credit_reservation set state = 'expired'
     where id = ${reservationId}::uuid and state = 'held'`;
}

/**
 * Release holds whose requests never came back — a crashed process would
 * otherwise keep that credit reserved forever. A client that vanished
 * mid-stream is not one of these: it is settled when it hangs up, and must
 * never be left for this sweep, which releases without charging.
 * Ten minutes is a hard ceiling: a longer request has its hold released early,
 * which is the cheaper of the two failure modes.
 */
export async function sweepExpired(sql: Sql): Promise<number> {
  const rows = await sql`
    update amux.credit_reservation set state = 'expired'
     where state = 'held' and expires_at < now()
    returning id`;
  return rows.length;
}

// ── operator surface ────────────────────────────────────────────────────────
// Everything below goes through the gateway rather than raw SQL because the
// gateway is the ledger's only writer (design §4.9.1). Two writers with
// different idempotency rules is how a money table drifts.

/** Credits granted to a team on first provisioning. See design §4.8. */
export const SIGNUP_GRANT_CREDITS = 10_000_000;

export type TopUpInput = {
  teamId: string;
  amountCredits: number;
  kind: "top_up" | "grant" | "adjustment" | "refund";
  idempotencyKey: string;
  note?: string | null;
};

export type TopUpResult = { applied: boolean; balanceCredits: number };

/**
 * Add credits to a team, exactly once per `idempotencyKey`.
 *
 * Idempotency is enforced by a unique index rather than a read-then-write, so
 * two concurrent deliveries of the same payment cannot both pass the check.
 * `applied: false` means this key was already recorded — the caller retried, or
 * a payment provider delivered the same purchase twice.
 */
export async function topUp(sql: Sql, input: TopUpInput): Promise<TopUpResult> {
  return sql.begin(async (tx) => {
    const inserted = await tx<{ id: string }[]>`
      insert into amux.credit_ledger
        (team_id, kind, amount_credits, idempotency_key, note)
      values
        (${input.teamId}::uuid, ${input.kind}, ${input.amountCredits},
         ${input.idempotencyKey}, ${input.note ?? null})
      on conflict (team_id, idempotency_key) where idempotency_key is not null
        do nothing
      returning id`;

    if (inserted.length === 0) {
      const [row] = await tx<{ balance_credits: string }[]>`
        select balance_credits from amux.team_credit_balance
         where team_id = ${input.teamId}::uuid`;
      return { applied: false, balanceCredits: Number(row?.balance_credits ?? 0) };
    }

    const [before] = await tx<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance
       where team_id = ${input.teamId}::uuid
         for update`;
    const previous = before ? Number(before.balance_credits) : 0;
    const [row] = await tx<{ balance_credits: string }[]>`
      insert into amux.team_credit_balance (team_id, balance_credits)
      values (${input.teamId}::uuid, ${input.amountCredits})
      on conflict (team_id) do update
        set balance_credits = amux.team_credit_balance.balance_credits + ${input.amountCredits},
            updated_at = now()
      returning balance_credits`;
    const next = Number(row.balance_credits);
    await syncLowBalanceAlertSafe(tx, input.teamId, previous, next);
    return { applied: true, balanceCredits: next };
  });
}

export type BackfillResult = { scanned: number; granted: number; vanished: number };

/**
 * Give every team that has never been credited its signup grant.
 *
 * This is the gate on turning enforcement on. Phase 0/1 meter without
 * charging, so every pre-existing team sits at a zero balance; flipping
 * `CREDITS_ENFORCED` before this runs 402s all of them at once (§4.8.1).
 *
 * Safe to re-run: the per-team idempotency key means a second pass grants
 * nothing. Safe to run while serving, too — each team is its own transaction,
 * so a large backfill never holds a long lock.
 *
 * `onlyTeamIds` narrows the sweep. Production leaves it unset — covering every
 * team is the entire point. Tests set it, because the suites run as parallel
 * processes against one database: an unscoped sweep credits whatever teams the
 * *other* suites happen to have uncredited at that instant, landing a grant in
 * the middle of their arithmetic. That is not hypothetical, it broke main —
 * `e2e.test.ts` resets a team to 1000 and refunds 5000 expecting -4000, and a
 * concurrent unscoped backfill of 777 made it -3223.
 */
export async function backfillSignupGrants(
  sql: Sql,
  amountCredits: number = SIGNUP_GRANT_CREDITS,
  onlyTeamIds?: readonly string[],
): Promise<BackfillResult> {
  // Through a security-definer function: amux.teams carries RLS, and a plain
  // select returns zero rows for the gateway's role -- a backfill that grants
  // nothing and exits 0, right before enforcement is switched on.
  const teams = onlyTeamIds
    ? await sql<{ team_id: string }[]>`
        select team_id from amux.ai_gateway_teams_missing_signup_grant()
        where team_id = any(${onlyTeamIds as string[]}::uuid[])`
    : await sql<{ team_id: string }[]>`
        select team_id from amux.ai_gateway_teams_missing_signup_grant()`;
  let granted = 0;
  let vanished = 0;
  for (const t of teams) {
    try {
      const r = await topUp(sql, {
        teamId: t.team_id,
        amountCredits,
        kind: "grant",
        idempotencyKey: `signup_grant:${t.team_id}`,
        note: "signup grant (backfill)",
      });
      if (r.applied) granted += 1;
    } catch (err) {
      // The team list is a snapshot; a team deleted between the scan and its
      // grant fails the ledger's foreign key. Skip it and keep going — this
      // runs over every team on the deployment, and one deletion mid-run must
      // not abort the rest. It is the gate on enabling enforcement, so a
      // partial backfill that reports success is the dangerous outcome.
      if ((err as { code?: string })?.code === "23503") {
        vanished += 1;
        continue;
      }
      throw err;
    }
  }
  return { scanned: teams.length, granted, vanished };
}

export type ReconcileRow = {
  teamId: string;
  balanceCredits: number;
  ledgerCredits: number;
  reason: "drift" | "negative";
};

/**
 * Daily audit. Materialising the balance is what makes `select ... for update`
 * possible; this is the price of that choice.
 *
 * Two findings, both actionable:
 *   drift    — balance and ledger disagree, so one of them is wrong
 *   negative — a balance below zero, which only a refund should ever produce
 *              (§4.9.5). The non-negative CHECK was deliberately omitted so
 *              refunds work, and this is what replaces it.
 */
export async function reconcile(sql: Sql): Promise<ReconcileRow[]> {
  const rows = await sql<
    { team_id: string; balance: string; ledger: string }[]
  >`
    select b.team_id,
           b.balance_credits::text as balance,
           coalesce((select sum(amount_credits) from amux.credit_ledger l
                      where l.team_id = b.team_id), 0)::text as ledger
      from amux.team_credit_balance b`;
  const out: ReconcileRow[] = [];
  for (const r of rows) {
    const balance = Number(r.balance);
    const ledger = Number(r.ledger);
    if (balance !== ledger) {
      out.push({ teamId: r.team_id, balanceCredits: balance, ledgerCredits: ledger, reason: "drift" });
    } else if (balance < 0) {
      out.push({ teamId: r.team_id, balanceCredits: balance, ledgerCredits: ledger, reason: "negative" });
    }
  }
  return out;
}

/**
 * Usage rows older than the retention window. 13 months keeps a full
 * year-over-year comparison available and nothing more.
 *
 * Deleted in bounded batches: one unbounded DELETE over a table that only ever
 * grows is how a retention job turns into an outage.
 */
export async function pruneUsage(sql: Sql, months = 13, batch = 5000): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await sql`
      delete from amux.ai_usage_logs
       where id in (
         select id from amux.ai_usage_logs
          where created_at < now() - ${`${months} months`}::interval
          limit ${batch}
       )
      returning id`;
    total += rows.length;
    if (rows.length < batch) return total;
  }
}

export type OrgCredits = {
  orgId: string;
  balanceCredits: number;
  teams: Array<{ teamId: string; name: string; balanceCredits: number }>;
};

/** Teams of an org with their balances; a team with no balance row is zero. */
export async function orgCredits(sql: Sql, orgId: string): Promise<OrgCredits> {
  const rows = await sql<{ team_id: string; team_name: string; balance: string }[]>`
    select t.team_id, t.team_name, coalesce(b.balance_credits, 0)::text as balance
      from amux.ai_gateway_org_teams(${orgId}::uuid) t
      left join amux.team_credit_balance b on b.team_id = t.team_id`;
  const teams = rows.map((r) => ({
    teamId: r.team_id,
    name: r.team_name,
    balanceCredits: Number(r.balance),
  }));
  return { orgId, balanceCredits: teams.reduce((s, t) => s + t.balanceCredits, 0), teams };
}

export type LowBalanceAlertClaim = {
  teamId: string;
  balanceCredits: number;
  thresholdCredits: number;
};

/**
 * Lease pending low-balance alerts for FC to deliver. `skip locked` lets two
 * replicas drain without waiting on each other; a claim older than two
 * minutes is treated as abandoned so a crashed replica cannot strand it.
 */
export async function claimLowBalanceAlerts(sql: Sql, limit = 50): Promise<LowBalanceAlertClaim[]> {
  return sql.begin(async (tx) => {
    const rows = await tx<{
      team_id: string;
      balance_credits: string;
      threshold_credits: string;
    }[]>`
      with picked as (
        select b.team_id
          from amux.team_credit_balance b
         where b.low_balance_alert_pending
           and (b.low_balance_alert_claimed_at is null
                or b.low_balance_alert_claimed_at < now() - interval '2 minutes')
         order by b.updated_at
         limit ${limit}
         for update skip locked
      )
      update amux.team_credit_balance b
         set low_balance_alert_claimed_at = now()
        from picked
       where b.team_id = picked.team_id
      returning b.team_id,
                b.balance_credits::text as balance_credits,
                coalesce(
                  (select s.low_balance_credits from amux.team_credit_settings s
                    where s.team_id = b.team_id),
                  ${DEFAULT_LOW_BALANCE_CREDITS}
                )::text as threshold_credits`;
    return rows.map((r) => ({
      teamId: r.team_id,
      balanceCredits: Number(r.balance_credits),
      thresholdCredits: Number(r.threshold_credits),
    }));
  });
}

export async function ackLowBalanceAlerts(sql: Sql, teamIds: readonly string[]): Promise<number> {
  if (teamIds.length === 0) return 0;
  const rows = await sql`
    update amux.team_credit_balance
       set low_balance_alert_pending = false,
           low_balance_alert_claimed_at = null
     where team_id = any(${teamIds as string[]}::uuid[])
       and low_balance_alert_pending
    returning team_id`;
  return rows.length;
}

export async function releaseLowBalanceAlerts(sql: Sql, teamIds: readonly string[]): Promise<number> {
  if (teamIds.length === 0) return 0;
  const rows = await sql`
    update amux.team_credit_balance
       set low_balance_alert_claimed_at = null
     where team_id = any(${teamIds as string[]}::uuid[])
       and low_balance_alert_pending
    returning team_id`;
  return rows.length;
}

export async function orgOwnsTeam(sql: Sql, orgId: string, teamId: string): Promise<boolean> {
  const rows = await sql<{ team_id: string }[]>`
    select team_id from amux.ai_gateway_org_teams(${orgId}::uuid) where team_id = ${teamId}::uuid`;
  return rows.length > 0;
}
