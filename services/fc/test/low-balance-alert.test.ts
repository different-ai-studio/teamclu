import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deliverLowBalanceAlert,
  drainLowBalanceAlerts,
  lowBalanceInboxPayload,
} from "../src/lib/low-balance-alert.js";

test("inbox payload is an admin hint, not a chat message", () => {
  assert.deepEqual(JSON.parse(lowBalanceInboxPayload({
    teamId: "team-1",
    balanceCredits: 99,
    thresholdCredits: 1000,
    ts: 42,
  })), {
    v: 2,
    type: "credits.low_balance",
    team_id: "team-1",
    balance_credits: 99,
    threshold_credits: 1000,
    ts: 42,
  });
});

test("delivery publishes only to the owner/admin user ids it is given", async () => {
  const sent: { topic: string; body: string }[] = [];
  const result = await deliverLowBalanceAlert(
    { teamId: "team-1", balanceCredits: 10, thresholdCredits: 1000 },
    {
      adminUserIds: async () => ["owner-1", "admin-1", "owner-1"],
      publish: async (topic, body) => { sent.push({ topic, body }); },
      now: () => 7,
    },
  );
  assert.equal(result.recipients, 2);
  assert.equal(result.sent, 2);
  assert.deepEqual(sent.map((row) => row.topic).sort(), ["inbox/admin-1", "inbox/owner-1"]);
  assert.equal(JSON.parse(sent[0].body).type, "credits.low_balance");
});

test("drain acks a delivered claim and does not notify twice", async () => {
  const published: string[] = [];
  const acked: string[][] = [];
  let pending = [{ teamId: "team-1", balanceCredits: 5, thresholdCredits: 1000 }];
  const deps = {
    claim: async () => {
      const items = pending;
      pending = [];
      return items;
    },
    ack: async (teamIds: string[]) => { acked.push(teamIds); },
    release: async () => {},
    adminUserIds: async () => ["owner-1"],
    publish: async (topic: string) => { published.push(topic); },
  };
  const first = await drainLowBalanceAlerts(deps);
  const second = await drainLowBalanceAlerts(deps);
  assert.equal(first.delivered, 1);
  assert.equal(second.claimed, 0);
  assert.deepEqual(published, ["inbox/owner-1"]);
  assert.deepEqual(acked, [["team-1"]]);
});

test("drain releases the lease when recipient lookup fails", async () => {
  const released: string[][] = [];
  const result = await drainLowBalanceAlerts({
    claim: async () => [{ teamId: "team-1", balanceCredits: 5, thresholdCredits: 1000 }],
    ack: async () => {},
    release: async (teamIds) => { released.push(teamIds); },
    adminUserIds: async () => { throw new Error("lookup failed"); },
    publish: async () => {},
  });
  assert.equal(result.released, 1);
  assert.deepEqual(released, [["team-1"]]);
});
