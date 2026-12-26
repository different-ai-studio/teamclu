"use strict";

// Pipe an array of consecutive Ops MCP query_sls_logs results (service emqx,
// search dropped_msg_due_to_mqueue_is_full), each extended with its request's
// ISO from/to. Split capped windows before use. Never print raw log data.
const { createHash } = require("node:crypto");

function summarize(windows) {
  const clients = new Set();
  const seen = new Set();
  let end;
  let details = 0, summaries = 0, live = 0, desktop = 0;
  if (!Array.isArray(windows) || !windows.length) throw Error("missing windows");
  for (const w of windows) {
    const start = Date.parse(w.from);
    if (w.service !== "emqx" || w.complete !== true || w.truncated ||
        !Array.isArray(w.logs) || w.logs.length >= 100 ||
        (end !== undefined && start !== end) || !(Date.parse(w.to) > start)) {
      throw Error("incomplete or non-contiguous windows");
    }
    end = Date.parse(w.to);
    for (const { message } of w.logs) {
      if (!message.includes("dropped_msg_due_to_mqueue_is_full")) continue;
      const key = createHash("sha256").update(message).digest("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      if (message.includes("msg: log_events_throttled_during_last_period")) {
        summaries++;
        continue;
      }
      const client = /\bclientid: ([^,\s]+)/.exec(message)?.[1];
      if (!client || !message.includes("msg: dropped_msg_due_to_mqueue_is_full,")) {
        throw Error("unrecognized overflow log");
      }
      clients.add(client);
      details++;
      if (/^teamclu-[a-f0-9]{8}-[a-f0-9]{8}$/.test(client)) desktop++;
      if (/topic: amux\/[^/ ,]+\/session\/[^/ ,]+\/live,/.test(message)) live++;
    }
  }
  const hours = (end - Date.parse(windows[0].from)) / 3600000;
  return {
    hours, visibleWarnings: details, visibleWarningsPerHour: details / hours,
    affectedSubscriberIds: clients.size, desktopPatternWarnings: desktop,
    sessionLiveWarnings: live, throttleSummaries: summaries,
    // Requires independent broker counter deltas. Neither cumulative queue
    // counters nor throttled log counts are a measurement of lost messages.
    actualDrops: null,
  };
}

module.exports = { summarize };
if (require.main === module) {
  try {
    console.log(JSON.stringify(summarize(JSON.parse(require("node:fs").readFileSync(0, "utf8")))));
  } catch {
    console.error("Invalid or incomplete EMQX input. Check window coverage, limits and log format.");
    process.exitCode = 1;
  }
}
