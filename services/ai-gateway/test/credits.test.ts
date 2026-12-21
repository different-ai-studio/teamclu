/**
 * Credits enforcement against a real Postgres carrying the real migrations.
 *
 * These are not unit tests with a fake: the property under test is what
 * concurrent transactions do to one balance row, which no mock reproduces.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { connect, type Sql } from "../src/db.js";
import {
  ackLowBalanceAlerts, backfillSignupGrants, claimLowBalanceAlerts, pruneUsage,
  reconcile, release, reserve, settle, SIGNUP_GRANT_CREDITS, sweepExpired, topUp,
  DEFAULT_LOW_BALANCE_CREDITS,
} from "../src/credits.js";
import { usageReport } from "../src/report.js";

const DB = process.env.DATABASE_URL;
const ADMIN_DB = process.env.ADMIN_DATABASE_URL ?? DB;

let sql: Sql;
let admin: Sql;
let teamId: string;
let memberId: string;
let agentId: string;

const USER_A = "aaaaaaaa-0000-4000-8000-000000000001";
const USER_B = "aaaaaaaa-0000-4000-8000-000000000002";

before(async () => {
  if (!DB) return;
  sql = connect(DB);
  admin = connect(ADMIN_DB!);
  await admin`insert into auth.users (id) values (${USER_A}::uuid), (${USER_B}::uuid)
              on conflict (id) do nothing`;
  [{ id: teamId }] = await admin<{ id: string }[]>`
    insert into amux.teams (slug, name) values (${`credits-${Date.now()}`}, 'credits test')
    returning id`;
  [{ id: memberId }] = await admin<{ id: string }[]>`
    insert into amux.actors (team_id, actor_type, display_name, user_id)
    values (${teamId}::uuid, 'member', 'Member', ${USER_A}) returning id`;
  [{ id: agentId }] = await admin<{ id: string }[]>`
    insert into amux.actors (team_id, actor_type, display_name, user_id)
    values (${teamId}::uuid, 'agent', 'Agent', ${USER_B}) returning id`;
});

after(async () => {
  if (!DB) return;
  await admin`delete from amux.teams where id = ${teamId}::uuid`;
  await admin`delete from auth.users where id in (${USER_A}::uuid, ${USER_B}::uuid)`;
  await sql.end();
  await admin.end();
});

/** Reset the wallet between tests so each starts from a known balance. */
async function setBalance(credits: number) {
  await admin`
    insert into amux.team_credit_balance (team_id, balance_credits)
    values (${teamId}::uuid, ${credits})
    on conflict (team_id) do update set
      balance_credits = ${credits},
      low_balance_alerted = false,
      low_balance_alert_pending = false,
      low_balance_alert_claimed_at = null`;
}

async function alertFlags() {
  const [row] = await admin<{
    low_balance_alerted: boolean;
    low_balance_alert_pending: boolean;
  }[]>`
    select low_balance_alerted, low_balance_alert_pending
      from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  return row;
}

async function settleUsage(credits: number) {
  const [u] = await sql<{ id: string }[]>`
    insert into amux.ai_usage_logs
      (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits)
    values (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', ${credits})
    returning id`;
  await settle(sql, { reservationId: null, teamId, actorId: memberId, credits, usageLogId: u.id });
}

beforeEach(async () => {
  if (!DB) return;
  await admin`delete from amux.credit_reservation where team_id = ${teamId}::uuid`;
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.ai_usage_logs where team_id = ${teamId}::uuid`;
  await admin`delete from amux.member_credit_quota where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_settings where team_id = ${teamId}::uuid`;
});

const member = { teamId: () => teamId, actorId: () => memberId, actorType: "member" };

test("a hold within the balance succeeds", { skip: !DB }, async () => {
  await setBalance(1000);
  const r = await reserve(sql, {
    teamId, actorId: memberId, actorType: "member", holdCredits: 400,
  });
  assert.ok(r.ok);
});

test("a hold beyond the balance is refused with insufficient_credits", { skip: !DB }, async () => {
  await setBalance(100);
  const r = await reserve(sql, {
    teamId, actorId: memberId, actorType: "member", holdCredits: 400,
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "insufficient_credits");
});

test("concurrent holds cannot overspend the balance", { skip: !DB }, async () => {
  // THE reason reservations exist. Ten simultaneous requests against a balance
  // that fits three: without the row lock every one of them reads 1000 and
  // proceeds, and the team spends 3.3x what it has. Agent traffic is concurrent
  // by construction, so this is the ordinary case, not a stress test.
  await setBalance(1000);
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 300 }),
    ),
  );
  const granted = results.filter((r) => r.ok).length;
  assert.equal(granted, 3, `expected exactly 3 holds to fit in 1000, got ${granted}`);

  const [{ held }] = await sql<{ held: string }[]>`
    select coalesce(sum(amount_credits),0)::text as held from amux.credit_reservation
     where team_id = ${teamId}::uuid and state = 'held'`;
  assert.ok(Number(held) <= 1000, "total held never exceeds the balance");
});

test("settlement debits the balance and writes a matching ledger row", { skip: !DB }, async () => {
  await setBalance(1000);
  const r = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 400 });
  assert.ok(r.ok);
  const [usage] = await sql<{ id: string }[]>`
    insert into amux.ai_usage_logs
      (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits)
    values (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 250)
    returning id`;

  await settle(sql, {
    reservationId: r.ok ? r.reservationId : null,
    teamId, actorId: memberId, credits: 250, usageLogId: usage.id,
  });

  const [bal] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(bal.balance_credits), 750, "charged the actual cost, not the hold");

  const [led] = await sql<{ amount_credits: string; kind: string }[]>`
    select amount_credits, kind from amux.credit_ledger where team_id = ${teamId}::uuid`;
  assert.equal(led.kind, "usage");
  assert.equal(Number(led.amount_credits), -250);

  const [res] = await sql<{ state: string }[]>`
    select state from amux.credit_reservation where team_id = ${teamId}::uuid`;
  assert.equal(res.state, "settled", "the hold is released, not left outstanding");
});

test("the balance always equals the sum of the ledger", { skip: !DB }, async () => {
  // The invariant the daily reconciliation job checks. Materialising the
  // balance is what makes `for update` possible; this is its cost.
  await setBalance(1000);
  await admin`insert into amux.credit_ledger (team_id, kind, amount_credits)
              values (${teamId}::uuid, 'grant', 1000)`;
  for (const amount of [120, 30, 7]) {
    const [u] = await sql<{ id: string }[]>`
      insert into amux.ai_usage_logs
        (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits)
      values (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', ${amount})
      returning id`;
    await settle(sql, { reservationId: null, teamId, actorId: memberId, credits: amount, usageLogId: u.id });
  }
  const [row] = await sql<{ balance: string; ledger: string }[]>`
    select b.balance_credits::text as balance,
           (select coalesce(sum(amount_credits),0) from amux.credit_ledger where team_id = ${teamId}::uuid)::text as ledger
      from amux.team_credit_balance b where b.team_id = ${teamId}::uuid`;
  assert.equal(row.balance, row.ledger);
});

test("a member over their period quota is refused while the team still has credit", { skip: !DB }, async () => {
  await setBalance(1_000_000);
  await admin`insert into amux.team_credit_settings (team_id, period) values (${teamId}::uuid, 'month')`;
  await admin`insert into amux.member_credit_quota (team_id, actor_id, limit_credits)
              values (${teamId}::uuid, ${memberId}::uuid, 500)`;
  await admin`insert into amux.ai_usage_logs
              (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits)
              values (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 450)`;

  const r = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 100 });
  assert.equal(r.ok, false);
  // Distinct from insufficient_credits: this one is fixed by raising a limit,
  // not by topping up. Same message for both sends people to the wrong remedy.
  if (!r.ok) assert.equal(r.code, "quota_exceeded");
});

test("in-flight holds count toward the quota", { skip: !DB }, async () => {
  // Otherwise two concurrent requests each see "450 used of 500" and both pass.
  await setBalance(1_000_000);
  await admin`insert into amux.member_credit_quota (team_id, actor_id, limit_credits)
              values (${teamId}::uuid, ${memberId}::uuid, 500)`;
  const first = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 400 });
  assert.ok(first.ok);
  const second = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 400 });
  assert.equal(second.ok, false);
});

test("an agent with no quota row is unlimited", { skip: !DB }, async () => {
  // Cron and unattended agents run with nobody watching: stalling one on a
  // limit no one is awake to raise turns a spend cap into an outage.
  await setBalance(1_000_000);
  await admin`insert into amux.team_credit_settings (team_id, period, default_limit_credits)
              values (${teamId}::uuid, 'month', 100)`;
  const r = await reserve(sql, { teamId, actorId: agentId, actorType: "agent", holdCredits: 50_000 });
  assert.ok(r.ok, "an agent is not held to the member default");
});

test("an agent WITH an explicit quota row is held to it", { skip: !DB }, async () => {
  // Unlimited-by-default is a default, not a licence: an operator who sets one
  // deliberately must still be obeyed.
  await setBalance(1_000_000);
  await admin`insert into amux.member_credit_quota (team_id, actor_id, limit_credits)
              values (${teamId}::uuid, ${agentId}::uuid, 100)`;
  const r = await reserve(sql, { teamId, actorId: agentId, actorType: "agent", holdCredits: 500 });
  assert.equal(r.ok, false);
});

test("a member falls back to the team default limit", { skip: !DB }, async () => {
  await setBalance(1_000_000);
  await admin`insert into amux.team_credit_settings (team_id, period, default_limit_credits)
              values (${teamId}::uuid, 'month', 100)`;
  const r = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 500 });
  assert.equal(r.ok, false);
});

test("releasing a hold returns the credit to the pool", { skip: !DB }, async () => {
  await setBalance(1000);
  const first = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 900 });
  assert.ok(first.ok);
  const blocked = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 900 });
  assert.equal(blocked.ok, false);

  await release(sql, first.ok ? first.reservationId : null);
  const after = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 900 });
  assert.ok(after.ok, "a released hold frees the credit for the next request");
});

test("the sweeper expires holds whose request never came back", { skip: !DB }, async () => {
  // A crashed process or a client that vanished mid-stream would otherwise keep
  // that credit reserved forever.
  await setBalance(1000);
  await admin`
    insert into amux.credit_reservation (team_id, actor_id, amount_credits, expires_at)
    values (${teamId}::uuid, ${memberId}::uuid, 900, now() - interval '1 minute')`;
  const blocked = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 900 });
  assert.equal(blocked.ok, false, "the stale hold still blocks before the sweep");

  assert.equal(await sweepExpired(sql), 1);
  const after = await reserve(sql, { teamId, actorId: memberId, actorType: "member", holdCredits: 900 });
  assert.ok(after.ok);
});

test("a team with no balance row gets the signup grant, and no more", { skip: !DB }, async () => {
  // The fail-open this guards has not changed: a missing row must never read as
  // "no limit known". What changed is the remedy — the team is now granted a
  // FINITE amount on first contact rather than refused outright, so the test
  // proves the ceiling instead of the refusal.
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;

  const tooBig = await reserve(sql, {
    teamId, actorId: memberId, actorType: "member", holdCredits: SIGNUP_GRANT_CREDITS + 1,
  });
  assert.equal(tooBig.ok, false, "a hold larger than the grant must still be refused");
  if (!tooBig.ok) assert.equal(tooBig.code, "insufficient_credits");

  // ...and the grant it just received is exactly the signup amount, not unlimited.
  const [{ balance_credits }] = await admin<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(balance_credits), SIGNUP_GRANT_CREDITS);
});

// ── the signup grant on first contact ───────────────────────────────────────

/** A team with no balance row at all — what a brand-new signup looks like. */
async function makeUngrantedTeam(): Promise<{ id: string; actorId: string }> {
  const [{ id }] = await admin<{ id: string }[]>`
    insert into amux.teams (slug, name)
    values (${`fresh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}, 'fresh team')
    returning id`;
  const [{ id: actorId }] = await admin<{ id: string }[]>`
    insert into amux.actors (team_id, actor_type, display_name, user_id)
    values (${id}::uuid, 'member', 'Member', ${USER_A}) returning id`;
  return { id, actorId };
}

test("a brand-new team is granted on its first request, not hard-stopped", { skip: !DB }, async () => {
  // Before this, the grant was only ever issued by the manual backfill, so any
  // team created after the last run had no balance row — and reserve() reads a
  // missing row as a zero balance. Enforcement plus a new signup meant the user
  // could not send a single message.
  const team = await makeUngrantedTeam();
  try {
    const before = await admin<{ n: string }[]>`
      select count(*)::text as n from amux.team_credit_balance where team_id = ${team.id}::uuid`;
    assert.equal(before[0].n, "0", "fixture must start with no balance row");

    const r = await reserve(sql, {
      teamId: team.id, actorId: team.actorId, actorType: "member", holdCredits: 1000,
    });
    assert.equal(r.ok, true);

    const [{ balance_credits }] = await admin<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance where team_id = ${team.id}::uuid`;
    assert.equal(Number(balance_credits), SIGNUP_GRANT_CREDITS);

    const [{ idempotency_key }] = await admin<{ idempotency_key: string }[]>`
      select idempotency_key from amux.credit_ledger where team_id = ${team.id}::uuid`;
    assert.equal(idempotency_key, `signup_grant:${team.id}`, "same key the backfill uses — they cannot double-grant");
  } finally {
    await admin`delete from amux.teams where id = ${team.id}::uuid`;
  }
});

test("a team that SPENT down to zero is not re-granted", { skip: !DB }, async () => {
  // The dangerous version of this feature: "balance is zero, give them credits"
  // would refill anyone who ran out, forever. The signal is the absence of a
  // ROW — a team that spent its way to zero still has one.
  await setBalance(0);
  const r = await reserve(sql, {
    teamId: member.teamId(), actorId: member.actorId(), actorType: "member", holdCredits: 1,
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "insufficient_credits");
  const [{ balance_credits }] = await admin<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(balance_credits), 0, "still zero — no refill");
});

test("two concurrent first requests grant exactly once", { skip: !DB }, async () => {
  const team = await makeUngrantedTeam();
  try {
    const both = await Promise.all([
      reserve(sql, { teamId: team.id, actorId: team.actorId, actorType: "member", holdCredits: 1000 }),
      reserve(sql, { teamId: team.id, actorId: team.actorId, actorType: "member", holdCredits: 1000 }),
    ]);
    assert.deepEqual(both.map((r) => r.ok), [true, true]);
    const [{ n }] = await admin<{ n: string }[]>`
      select count(*)::text as n from amux.credit_ledger
       where team_id = ${team.id}::uuid and kind = 'grant'`;
    assert.equal(n, "1", "the unique index, not a read-then-write, is what makes this safe");
    const [{ balance_credits }] = await admin<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance where team_id = ${team.id}::uuid`;
    assert.equal(Number(balance_credits), SIGNUP_GRANT_CREDITS, "granted once, not twice");
  } finally {
    await admin`delete from amux.teams where id = ${team.id}::uuid`;
  }
});

// ── operator surface ────────────────────────────────────────────────────────

test("top-up credits the balance and records it in the ledger", { skip: !DB }, async () => {
  await setBalance(0);
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  const r = await topUp(sql, {
    teamId, amountCredits: 5000, kind: "top_up", idempotencyKey: "pay-1", note: "test",
  });
  assert.equal(r.applied, true);
  assert.equal(r.balanceCredits, 5000);
});

test("the same idempotency key never credits twice", { skip: !DB }, async () => {
  // A payment provider retrying delivery is normal, not exceptional. The unique
  // index does this, not a read-then-write, so two concurrent deliveries of the
  // same purchase cannot both pass the check.
  await setBalance(0);
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  const first = await topUp(sql, { teamId, amountCredits: 5000, kind: "top_up", idempotencyKey: "pay-dup" });
  const second = await topUp(sql, { teamId, amountCredits: 5000, kind: "top_up", idempotencyKey: "pay-dup" });
  assert.equal(first.applied, true);
  assert.equal(second.applied, false, "the retry is a no-op, not a second credit");
  assert.equal(second.balanceCredits, 5000);
});

test("concurrent deliveries of the same purchase credit once", { skip: !DB }, async () => {
  await setBalance(0);
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      topUp(sql, { teamId, amountCredits: 1000, kind: "top_up", idempotencyKey: "pay-race" }),
    ),
  );
  const applied = results.filter(
    (r) => r.status === "fulfilled" && r.value.applied,
  ).length;
  assert.equal(applied, 1, "exactly one delivery credits");
  const [bal] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(bal.balance_credits), 1000);
});

test("backfill grants every team that has never been credited", { skip: !DB }, async () => {
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await backfillSignupGrants(sql, 777, [teamId]);

  // Asserts THIS team, not a global count: the backfill sweeps every team on
  // the deployment, and other suites create and delete their own concurrently.
  // Scoping the sweep is the other half of that — asserting only our own team
  // kept the assertion honest, but an unscoped sweep still landed 777 in the
  // other suites' teams mid-arithmetic.
  const [bal] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(bal.balance_credits), 777, "the un-credited team was granted");
});

test("a team deleted mid-backfill is skipped, not fatal", { skip: !DB }, async () => {
  // The list is a snapshot. In production the sweep covers every team on the
  // deployment, so a deletion during the run is ordinary — and aborting would
  // leave a PARTIAL backfill right before enforcement is switched on, which is
  // the one outcome that must not happen quietly.
  const [{ id: doomed }] = await admin<{ id: string }[]>`
    insert into amux.teams (slug, name) values (${`doomed-${Date.now()}`}, 'doomed') returning id`;

  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;

  // The deletion has to land BETWEEN the scan and the grant. Deleting up front
  // proves nothing: the scan selects `from amux.teams`, so an already-deleted
  // team never comes back in the list and the 23503 branch is never reached —
  // the test passes because there is no second team, not because the skip
  // works. Hooking the scan reproduces the real ordering deterministically.
  let scanned = false;
  const vanishAfterScan = new Proxy(sql as unknown as (...a: unknown[]) => unknown, {
    apply(target, thisArg, args) {
      const pending = Reflect.apply(target, thisArg, args) as Promise<unknown>;
      if (scanned) return pending;
      scanned = true;
      return (async () => {
        const rows = await pending;
        await admin`delete from amux.teams where id = ${doomed}::uuid`;
        return rows;
      })();
    },
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown;
      // Methods (notably `sql.begin`, which topUp uses) must stay bound to the
      // real client, or postgres.js loses its internal state.
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as unknown as typeof sql;

  const result = await backfillSignupGrants(vanishAfterScan, 555, [teamId, doomed]);

  // This is the assertion the test was named for: the grant for `doomed` hit
  // the foreign key, was caught, and the sweep carried on.
  assert.equal(result.vanished, 1, "the deleted team was counted as vanished, not fatal");
  const [bal] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(bal.balance_credits), 555, "the surviving team is still granted");
});

test("backfill is safe to re-run", { skip: !DB }, async () => {
  // It is the gate on enabling enforcement, so it will be run more than once:
  // ahead of time, again after new teams appear, again if it half-failed.
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await backfillSignupGrants(sql, 777, [teamId]);
  const [before] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;

  const second = await backfillSignupGrants(sql, 777, [teamId]);
  const [after] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;

  assert.equal(after.balance_credits, before.balance_credits, "a second pass grants nothing");
  assert.ok(
    !second.scanned || second.granted < second.scanned || second.scanned === 0,
    "already-granted teams are not re-scanned into grants",
  );
});

test("backfill does not top up a team that already has credit", { skip: !DB }, async () => {
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await topUp(sql, {
    teamId, amountCredits: 50, kind: "grant", idempotencyKey: `signup_grant:${teamId}`,
  });
  await backfillSignupGrants(sql, 777, [teamId]);
  const [bal] = await sql<{ balance_credits: string }[]>`
    select balance_credits from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  assert.equal(Number(bal.balance_credits), 50, "an existing signup grant is left alone");
});

test("a scoped backfill leaves teams outside the scope alone", { skip: !DB }, async () => {
  // The six suites run as parallel processes against one database, so an
  // unscoped sweep credits whatever teams the *others* have uncredited at that
  // instant — landing 777 in the middle of their arithmetic. That is what made
  // e2e.test.ts's "1000, refund 5000, expect -4000" come out at -3223 and turn
  // main red. The sweep must touch only what it was asked about.
  const [{ id: bystander }] = await admin<{ id: string }[]>`
    insert into amux.teams (slug, name)
    values (${`bystander-${Date.now()}`}, 'bystander') returning id`;
  try {
    // A team that genuinely qualifies for the grant: no ledger row at all.
    await admin`delete from amux.credit_ledger where team_id = ${bystander}::uuid`;
    await admin`
      insert into amux.team_credit_balance (team_id, balance_credits)
      values (${bystander}::uuid, 1000)
      on conflict (team_id) do update set balance_credits = 1000`;

    await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
    await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
    await backfillSignupGrants(sql, 777, [teamId]);

    const [bal] = await sql<{ balance_credits: string }[]>`
      select balance_credits from amux.team_credit_balance where team_id = ${bystander}::uuid`;
    assert.equal(
      Number(bal.balance_credits),
      1000,
      "a scoped sweep credited a team it was not asked about",
    );
  } finally {
    await admin`delete from amux.credit_ledger where team_id = ${bystander}::uuid`;
    await admin`delete from amux.team_credit_balance where team_id = ${bystander}::uuid`;
    await admin`delete from amux.teams where id = ${bystander}::uuid`;
  }
});

test("reconcile is silent when balance and ledger agree", { skip: !DB }, async () => {
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await topUp(sql, { teamId, amountCredits: 1000, kind: "grant", idempotencyKey: "recon-ok" });
  const findings = (await reconcile(sql)).filter((f) => f.teamId === teamId);
  assert.deepEqual(findings, []);
});

test("reconcile reports drift between the balance and the ledger", { skip: !DB }, async () => {
  // The safety net that replaces the non-negative CHECK the schema omits: a
  // settlement bug shows up here rather than silently.
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await topUp(sql, { teamId, amountCredits: 1000, kind: "grant", idempotencyKey: "recon-drift" });
  await admin`update amux.team_credit_balance set balance_credits = 999
              where team_id = ${teamId}::uuid`;

  const [finding] = (await reconcile(sql)).filter((f) => f.teamId === teamId);
  assert.ok(finding, "drift is reported");
  assert.equal(finding.reason, "drift");
  assert.equal(finding.balanceCredits, 999);
  assert.equal(finding.ledgerCredits, 1000);
});

test("reconcile reports a negative balance", { skip: !DB }, async () => {
  // Only a refund against already-spent credits should produce one, and the
  // schema allows it on purpose (§4.9.5) — so it has to be visible.
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await topUp(sql, { teamId, amountCredits: 100, kind: "grant", idempotencyKey: "recon-neg-1" });
  await topUp(sql, { teamId, amountCredits: -300, kind: "refund", idempotencyKey: "recon-neg-2" });

  const [finding] = (await reconcile(sql)).filter((f) => f.teamId === teamId);
  assert.ok(finding, "a negative balance is reported");
  assert.equal(finding.reason, "negative");
  assert.equal(finding.balanceCredits, -200);
});

test("a refund can drive the balance negative without erroring", { skip: !DB }, async () => {
  // The reason team_credit_balance has no `check (balance_credits >= 0)`:
  // that constraint would roll back a legitimate refund of already-spent
  // credits. This is the test that stops someone "tidying up" by adding it.
  await admin`delete from amux.credit_ledger where team_id = ${teamId}::uuid`;
  await admin`delete from amux.team_credit_balance where team_id = ${teamId}::uuid`;
  await topUp(sql, { teamId, amountCredits: 10, kind: "grant", idempotencyKey: "neg-a" });
  const r = await topUp(sql, { teamId, amountCredits: -1000, kind: "refund", idempotencyKey: "neg-b" });
  assert.equal(r.balanceCredits, -990);
});

test("retention deletes only rows past the window", { skip: !DB }, async () => {
  await admin`delete from amux.ai_usage_logs where team_id = ${teamId}::uuid`;
  await admin`
    insert into amux.ai_usage_logs
      (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits, created_at)
    values
      (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 1, now() - interval '14 months'),
      (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 1, now() - interval '12 months'),
      (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 1, now())`;
  const deleted = await pruneUsage(sql, 13);
  assert.ok(deleted >= 1);
  const [{ n }] = await sql<{ n: number }[]>`
    select count(*)::int as n from amux.ai_usage_logs where team_id = ${teamId}::uuid`;
  assert.equal(n, 2, "12-month-old and current rows survive a 13-month window");
});

test("usage report attributes agent spend to the owning human", { skip: !DB }, async () => {
  // Settings leaderboard should show people, not device agents. Agent rows in
  // ai_usage_logs roll up to agents.owner_member_id.
  await admin`insert into amux.members (id, status) values (${memberId}::uuid, 'active')
              on conflict (id) do nothing`;
  await admin`
    insert into amux.agents (id, owner_member_id, status, visibility)
    values (${agentId}::uuid, ${memberId}::uuid, 'active', 'team')
    on conflict (id) do update set owner_member_id = excluded.owner_member_id`;
  await admin`
    insert into amux.ai_usage_logs
      (team_id, actor_id, public_model_id, backend_model_id, provider_id, credits)
    values
      (${teamId}::uuid, ${memberId}::uuid, 'default', 'ds-v4-flash', 'deepseek', 100),
      (${teamId}::uuid, ${agentId}::uuid, 'pro', 'ds-v4-pro', 'deepseek', 50),
      (${teamId}::uuid, null, 'default', 'ds-v4-flash', 'deepseek', 10)`;

  const report = await usageReport(sql, teamId, "month");
  const byId = new Map(report.byActor.map((r) => [r.actorId, r]));

  const human = byId.get(memberId);
  assert.ok(human, "member + owned-agent usage share one row");
  assert.equal(human.displayName, "Member");
  assert.equal(human.credits, 150);
  assert.equal(human.requests, 2);
  assert.equal(byId.has(agentId), false, "agent id must not appear once rolled up");

  const unattributed = byId.get(null);
  assert.ok(unattributed, "null actor_id bucket is still present");
  assert.equal(unattributed.displayName, null);
  assert.equal(
    report.byActor[report.byActor.length - 1].actorId,
    null,
    "unattributed sorts last so the UI can leave it unranked",
  );
});

test("crossing below 1000 points claims one pending admin alert", { skip: !DB }, async () => {
  await setBalance(DEFAULT_LOW_BALANCE_CREDITS);
  await settleUsage(1);
  const flags = await alertFlags();
  assert.equal(flags.low_balance_alerted, true);
  assert.equal(flags.low_balance_alert_pending, true);
});

test("further spend while still below the threshold does not re-arm the alert", { skip: !DB }, async () => {
  await setBalance(DEFAULT_LOW_BALANCE_CREDITS);
  await settleUsage(1);
  await ackLowBalanceAlerts(sql, [teamId]);
  await settleUsage(10);
  const flags = await alertFlags();
  assert.equal(flags.low_balance_alerted, true);
  assert.equal(flags.low_balance_alert_pending, false, "acked episode stays quiet");
});

test("top-up back to the threshold resets the episode so a later drop alerts again", { skip: !DB }, async () => {
  await setBalance(DEFAULT_LOW_BALANCE_CREDITS);
  await settleUsage(1);
  await ackLowBalanceAlerts(sql, [teamId]);
  await topUp(sql, {
    teamId, amountCredits: 1, kind: "top_up", idempotencyKey: "recover-low-balance",
  });
  let flags = await alertFlags();
  assert.equal(flags.low_balance_alerted, false);
  assert.equal(flags.low_balance_alert_pending, false);

  await settleUsage(1);
  flags = await alertFlags();
  assert.equal(flags.low_balance_alerted, true);
  assert.equal(flags.low_balance_alert_pending, true);
});

test("a wallet that starts already below the threshold is not claimed", { skip: !DB }, async () => {
  await setBalance(DEFAULT_LOW_BALANCE_CREDITS - 50);
  await settleUsage(1);
  const flags = await alertFlags();
  assert.equal(flags.low_balance_alerted, false);
  assert.equal(flags.low_balance_alert_pending, false);
});

test("claim leases a pending alert so a second drain does not see it", { skip: !DB }, async () => {
  await setBalance(DEFAULT_LOW_BALANCE_CREDITS);
  await settleUsage(1);
  const first = await claimLowBalanceAlerts(sql);
  assert.equal(first.some((row) => row.teamId === teamId), true);
  const second = await claimLowBalanceAlerts(sql);
  assert.equal(second.some((row) => row.teamId === teamId), false);
});
