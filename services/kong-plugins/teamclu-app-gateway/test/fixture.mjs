// Isolated Docker network. Only fake credentials and ephemeral certificates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";

const host = "wecom-2233.dev.teamclu.cn";
const fc = "finance.cn-hangzhou-vpc.fcapp.run";
const id = "11111111-2222-4333-8444-555555555555";
const token = "Bearer abc.def.ghi";
const path = "/report?a=1&a=2";
const body = "abc".repeat(65536);
async function read(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function request(url, data) {
  return new Promise((resolve, reject) => {
    const req = http.request("http://gateway:8000" + url, {
      method: data ? "POST" : "GET",
      headers: { host, authorization: "business", cookie: "a=1; __teamclu_app_session=session",
        "x-teamclu-user-id": "fake", "x-teamclu-origin-authorization": "fake" },
    }, async res => {
      try { resolve({status: res.statusCode, headers: res.headers, body: await read(res)}); }
      catch (err) { reject(err); }
    });
    req.on("error", reject).setTimeout(6000, () => req.destroy(Error("timeout")));
    if (data) req.write(data);
    req.end();
  });
}

if (process.argv[2] === "check") {
  for (let i=0; i<40; i++) {
    try { if ((await request("/internal")).status === 404) break; } catch {}
    await sleep(500);
  }
  assert.equal((await request("/__teamclu/sdk.js")).body, "legacy");
  assert.equal((await request("/missing")).status, 404);
  assert.equal((await request("/timeout")).status, 503);
  // Same server and CA, but a different DNS name must fail before HTTP.
  assert.equal((await request("/wrong-cert")).status, 502);
  const res = await request(path, body);
  assert.equal(res.status, 200);
  assert.equal(res.body, "data: ok\n\n");
  assert.deepEqual(res.headers["set-cookie"], ["a=1", "b=2"]);
  assert.equal(res.headers["content-disposition"], undefined);
  assert.equal(res.headers["x-teamclu-origin-authorization"], undefined);
  assert.deepEqual(await (await fetch("http://127.0.0.1:9000/count")).json(), [4,1,1]);
  console.log("Kong HTTP authorization, direct FC, denial, timeout, cookies and legacy routing passed");
} else {
  let auth=0, calls=0, legacy=0;
  const tls = {key:readFileSync("tls.key"), cert:readFileSync("tls.crt")};
  http.createServer((req,res) => {
    if (req.url === "/count") return res.end(JSON.stringify([auth,calls,legacy]));
    legacy++;
    assert.equal(req.url, "/__teamclu/sdk.js");
    assert.equal(req.headers["x-teamclu-apps-only"], "1");
    res.end("legacy");
  }).listen(9000);
  http.createServer(async (req,res) => {
    auth++;
    assert.equal(req.headers.host, "app-gateway-auth.teamclu-dev.svc.cluster.local");
    assert.equal(req.url, "/internal/app-gateway/authorize");
    assert(!req.headers.authorization && !req.headers.cookie);
    const input=JSON.parse(await read(req));
    assert.equal(input.host, host);
    assert.equal(input.appSession, "session");
    assert(!input.body && !input.authorization);
    if (input.requestTarget === "/timeout") return;
    const mismatch = input.requestTarget === "/wrong-cert";
    if (!mismatch && input.requestTarget !== "/missing") assert.equal(input.requestTarget, path);
    res.setHeader("Content-Type","application/json");
    res.setHeader("Cache-Control","no-store");
    res.end(JSON.stringify(input.requestTarget === "/missing" ? {decision:"respond",status:404} :
      {decision:"allow", appId:id, environmentId:null, identity:null, renewalCookie:null,
        originHost:mismatch ? "mismatch.cn-hangzhou-vpc.fcapp.run" : fc, originAuthorization:token}));
  }).listen(9001);
  https.createServer(tls, async (req,res) => {
    calls++;
    assert.equal(req.socket.servername, fc);
    assert.equal(req.headers.host, fc);
    assert.equal(req.headers["x-forwarded-host"], host);
    assert.equal(req.headers["x-forwarded-proto"], "https");
    assert.equal(req.headers["x-teamclu-origin-authorization"], token);
    assert.equal(req.headers["x-teamclu-user-id"], undefined);
    assert.equal(req.headers.authorization, "business");
    assert.equal(req.headers.cookie, "a=1");
    assert.equal(req.method, "POST");
    assert.equal(req.url, path);
    assert.equal(await read(req), body);
    res.writeHead(200, {"Content-Type":"text/event-stream","Content-Disposition":"attachment",
      "Set-Cookie":["a=1","__teamclu_app_session=wrong","b=2"],"X-Teamclu-Origin-Authorization":token});
    res.write("data: ok\n");
    res.end("\n");
  }).listen(443);
}
