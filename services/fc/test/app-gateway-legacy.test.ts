import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import type { LookupVanityApp } from "../src/lib/apps-vanity.js";

function fixture(lookupVanityApp?: LookupVanityApp) {
  const app = createApp({
    createRepository: () => ({}), createAuthRepository: () => ({}), lookupVanityApp,
  } as Parameters<typeof createApp>[0]);
  return (path: string, marked = true) => app.request("https://fin.example.org" + path, {
    headers: marked ? { "x-teamclu-apps-only": "1" } : {},
  });
}

test("Apps-only marker never lets an unknown app reach platform routes", async () => {
  for (const request of [fixture(), fixture(async () => null)]) {
    assert.equal((await request("/healthz", false)).status, 200);
    assert.equal((await request("/healthz")).status, 404);
    assert.equal((await request("/__teamclu/sdk.js")).status, 404);
  }
  const failed = fixture(async () => { throw Error("offline"); });
  assert.equal((await failed("/healthz")).status, 503);
});

test("only verified aliases may invoke a compatibility handler", async () => {
  const alias = (domain: string) => fixture(async () => ({
    id: "11111111-2222-4333-8444-555555555555", slug: "finance",
    fcStatus: "live", fcEndpoint: "https://demo.cn-hangzhou-vpc.fcapp.run",
    orgId: null, authMode: "none", authScope: "all", authAudience: "any", authRules: [],
    customDomain: domain, customDomainVerifiedAt: "2027-01-01",
  }));
  const request = alias("other.example.org");
  assert.equal((await alias("fin.example.org")("/__teamclu/sdk.js")).status, 200);
  assert.equal((await request("/__teamclu/sdk.js")).status, 404);
  assert.equal((await request("/internal/caddy/ask?domain=fin.example.org")).status, 404);
});
