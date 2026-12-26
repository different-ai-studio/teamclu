"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize } = require("../emqx-overflow-summary");

const signature = "dropped_msg_due_to_mqueue_is_full";
const warning = { message: `clientid: teamclu-12345678-abcdefab, msg: ${signature}, topic: amux/t/session/private/live, queue: #{dropped => 9999}, payload: secret` };
const first = {
  from: "2026-12-25T00:00:00Z", to: "2026-12-25T01:00:00Z",
  service: "emqx", complete: true, logs: [warning, warning],
};

test("counts visible events and distinct subscribers without exporting identifiers or summing drops", () => {
  const second = { ...first, from: first.to, to: "2026-12-25T02:00:00Z", logs: [
    { message: warning.message.replace("session/private/live", "actor/state") },
    { message: `msg: log_events_throttled_during_last_period, dropped: #{${signature} => 50}` },
  ] };
  assert.deepEqual(summarize([first, second]), {
    hours: 2, visibleWarnings: 2, visibleWarningsPerHour: 1, affectedSubscriberIds: 1,
    desktopPatternWarnings: 2, sessionLiveWarnings: 1, throttleSummaries: 1, actualDrops: null,
  });
});

test("rejects incomplete or overlapping coverage", () => {
  for (const patch of [{ truncated: true }, { complete: false }, { logs: Array(100).fill(warning) }]) {
    assert.throws(() => summarize([{ ...first, ...patch }]));
  }
  assert.throws(() => summarize([first, first]));
});
