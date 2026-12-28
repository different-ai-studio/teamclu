import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { prepareCronEntry, redeemCronEntry, CRON_ENTRY_HEADER } from "../../src/lib/app-environments/cron-entry.js";
import { proxyToApp } from "../../src/lib/apps-vanity.js";

test("dispatch proof is bound to the exact signed request and never forwarded", async () => {
  const app = randomUUID(), env = randomUUID(), job = randomUUID(), claim = randomUUID();
  const url = new URL("https://test.example.org/check?v=1");
  const headers = { "x-teamclu-cron-job": job, "x-teamclu-cron-signature": "fixture", "content-length": "3" };
  process.env.APPS_AUTH_SESSION_SECRET = "test-only-signing-key-at-least-32-characters";
  await prepareCronEntry(claim,app,env,url,"POST",headers,"abc");
  let spent = false;
  const consume = async (id: string, jobId: string) => {
    assert.equal(id,claim);
    assert.equal(jobId,job);
    if (spent) return false;
    spent = true;
    return true;
  };
  const req = (changes: RequestInit = {}, path = url.href) =>
    new Request(path,{method:"POST",headers,body:"abc",...changes});
  const redeem = (r:Request) => redeemCronEntry(app,env,r,url.origin,consume);
  for (const r of [req({method:"PUT"}), req({body:"xyz"}), req({},url.href+"2"),
    req({headers:{...headers,"x-teamclu-cron-signature":"changed"}}),
    req({headers:{...headers,[CRON_ENTRY_HEADER]:"invalid"}})]) assert.equal(await redeem(r),false);
  assert.equal(await redeemCronEntry(app,env,req(),"https://other.example.org",consume),false);
  assert.equal(await redeemCronEntry(app,randomUUID(),req(),url.origin,consume),false);
  assert.equal(await redeemCronEntry(randomUUID(),env,req(),url.origin,consume),false);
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

test("expired tickets and user sessions cannot redeem a dispatch", async t => {
  process.env.APPS_AUTH_SESSION_SECRET = "test-only-signing-key-at-least-32-characters";
  const { mintAppSession, verifyAppSession } = await import("../../src/lib/apps-auth-session.js");
  const app = randomUUID(), env = randomUUID(), url = new URL("https://test.example.org/path");
  const headers: Record<string,string> = {"x-teamclu-cron-job":randomUUID()};
  t.mock.timers.enable({apis:["Date"], now:Date.now()});
  await prepareCronEntry(randomUUID(),app,env,url,"GET",headers);
  const proof = headers[CRON_ENTRY_HEADER];
  assert.equal(await verifyAppSession(proof,app),null);
  const redeem = () => redeemCronEntry(app,env,new Request(url,{headers}),url.origin,async()=>assert.fail("no claim consumption"));
  headers[CRON_ENTRY_HEADER] = (await mintAppSession({sub:"visitor",email:"user@example.org",appId:app})).token;
  assert.equal(await redeem(),false);
  headers[CRON_ENTRY_HEADER] = proof;
  t.mock.timers.tick(31000);
  assert.equal(await redeem(),false);
});
