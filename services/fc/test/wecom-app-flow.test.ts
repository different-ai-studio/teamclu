import { test } from "node:test";
import assert from "node:assert/strict";

import { createWecomAppFlow, type WecomAppFlowRow, type WecomAppFlowStore } from "../src/lib/sso/wecom-app-flow.js";

test("a WeCom app callback can be claimed and redeemed once across app login instances", async () => {
  let row: WecomAppFlowRow | null = null;
  let exchanged = 0;
  let active = true;
  const store: WecomAppFlowStore = {
    async create(value) { row = value; },
    async claimCallback(state, now) {
      if (!row || row.state !== state || row.callbackAt || row.expiresAt <= now) return null;
      row.callbackAt = now;
      return { ...row };
    },
    async finishCallback(_state, result) { Object.assign(row!, result); },
    async readHandoff(hash, browserHash, now) {
      if (!row || row.handoffHash !== hash || row.browserHash !== browserHash || row.consumedAt || row.expiresAt <= now) return null;
      return { ...row };
    },
    async consumeHandoff(hash, browserHash, now) {
      const match = await this.readHandoff(hash, browserHash, now);
      if (!match || row!.consumedAt) return false;
      row!.consumedAt = now;
      return true;
    },
    async consumeAppCode() { return false; },
  };
  const make = () => createWecomAppFlow({
    store, silentSuiteId: "wwsuite", qrSuiteId: "wwlogin", apiOrigin: "https://api.example.test", loginOrigin: "https://login.example.test",
    bindingForOrg: async () => active ? { tenantId: "wpbound" } : null,
    resolveIdentity: async () => { exchanged++; return { sub: "member", email: "member@teamclu.wecom" }; },
  });
  const first = make();
  const second = make();
  const qr = new URL(await first.start({
    appId: "app", orgId: "org", origin: "https://app.example.test", next: "/report?week=1",
    mode: "qr", browserNonce: "original-browser",
  }));
  assert.equal(qr.searchParams.get("appid"), "wwlogin");
  assert.equal(qr.searchParams.get("login_type"), "ServiceApp");
  const start = new URL(await first.start({
    appId: "app", orgId: "org", origin: "https://app.example.test", next: "/report?week=1",
    mode: "silent", browserNonce: "original-browser",
  }));
  assert.equal(start.searchParams.get("appid"), "wwsuite");
  const state = start.searchParams.get("state");
  const results = await Promise.allSettled([first.callback(state, "code"), second.callback(state, "code")]);
  assert.equal(exchanged, 1);
  const links = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  assert.equal(links.length, 1);
  const complete = new URL(links[0]!);
  assert.equal(complete.origin + complete.pathname, "https://login.example.test/oauth/wecom/complete");
  const handoff = complete.searchParams.get("handoff")!;
  assert.equal(await first.handoff(handoff, "other-browser"), null);
  const claimed = await second.handoff(handoff, "original-browser");
  assert.equal(claimed?.next, "/report?week=1");
  assert.equal(claimed?.userId, "member");
  active = false;
  assert.equal(await second.handoff(handoff, "original-browser"), null);
  active = true;
  const consumed = await Promise.all([first.consume(handoff, "original-browser"), second.consume(handoff, "original-browser")]);
  assert.deepEqual(consumed.sort(), [false, true]);
});
