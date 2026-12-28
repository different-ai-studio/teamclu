import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { prepareCronEntry, redeemCronEntry, CRON_ENTRY_HEADER } from "../../src/lib/app-environments/cron-entry.js";
import { proxyToApp } from "../../src/lib/apps-vanity.js";

test("dispatch proof is bound to the exact signed request and never forwarded", async () => {
  const app = randomUUID(), env = randomUUID(), job = randomUUID(), claim = randomUUID();
  const url = new URL("https://test.example.org/check?v=1");
  const headers = { "x-teamclu-cron-job": job, "x-teamclu-cron-signature": "fixture", "content-length": "3" };
  const expected = prepareCronEntry(claim, url, "POST", headers, "abc");
  let spent = false;
  const db = { rpc: async (name: string, input: any) => {
    assert.equal(name,"redeem_cron_entry");
    const ok = !spent && input.p_app === app && input.p_environment === env && input.p_job === job
      && input.p_claim === claim && input.p_digest === expected;
    spent ||= ok;
    return {data:ok};
  }};
  const req = (changes: RequestInit = {}, path = url.href) =>
    new Request(path,{method:"POST",headers,body:"abc",...changes});
  const redeem = (r:Request) => redeemCronEntry(db,app,env,r,url.origin);
  for (const r of [req({method:"PUT"}), req({body:"xyz"}), req({},url.href+"2"),
    req({headers:{...headers,"x-teamclu-cron-signature":"changed"}}),
    req({headers:{...headers,[CRON_ENTRY_HEADER]:"invalid"}})]) assert.equal(await redeem(r),false);
  assert.equal(await redeemCronEntry(db,app,env,req(),"https://other.example.org"),false);
  const original = req();
  assert.equal(await redeem(original),true);
  assert.equal(await redeem(req()),false);
  let forwarded = false;
  await proxyToApp(original,"https://fc.example.org",async (_url, init) => {
    const h = new Headers(init?.headers);
    assert.equal(h.has(CRON_ENTRY_HEADER),false);
    assert.equal(h.get("x-teamclu-cron-signature"),"fixture");
    forwarded = true;
    return new Response();
  });
  assert.equal(forwarded,true);
});
