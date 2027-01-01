import test, { after } from "node:test";
import assert from "node:assert/strict";
import { decodeJwt } from "jose";
import { authorizeAppRequest } from "../src/lib/app-gateway/authorize.js";
import type { VanityApp } from "../src/lib/apps-vanity.js";
import { mintAppSession } from "../src/lib/apps-auth-session.js";

const old = process.env.APPS_AUTH_SESSION_SECRET;
process.env.APPS_AUTH_SESSION_SECRET = "test-only-app-session-secret-at-least-32-bytes";
after(() => { if (old === undefined) delete process.env.APPS_AUTH_SESSION_SECRET; else process.env.APPS_AUTH_SESSION_SECRET=old; });

const host = "fin.example.org";
const input = { host, method: "GET", requestTarget: "/report?a=1&a=2", requestId: "test" };
const origin = "demo.cn-hangzhou-vpc.fcapp.run";
const app: VanityApp = {
  id: "11111111-2222-4333-8444-555555555555", slug: "finance",
  fcEndpoint: "https://" + origin, fcStatus: "live", orgId: null,
  authMode: "none", authScope: "all", authAudience: "any", authRules: [],
  customDomain: host, customDomainVerifiedAt: "2027-01-01",
};
const env = {
  APPS_REGION: "cn-hangzhou", LOGIN_DOMAIN: "login.apps.example.org",
  APPS_PUBLIC_DOMAIN: "apps.example.org", APPS_FC_ORIGIN_MODE: "private-trigger-jwt",
  APPS_FC_ROUTE_DOMAIN: "origin.example.org",
  APPS_FC_ORIGIN_KEYRING: JSON.stringify({ active: { version: "v1", key: Buffer.alloc(32, 1).toString("base64url") } }),
};
function fixture(row: VanityApp | null = app) {
  const calls: string[] = [];
  return { calls, env, lookup: async (name: string) => { calls.push(name); return row; },
    verifyOrigin: async (endpoint: string) => { calls.push(endpoint); },
    gate: { resolveRoleIdentities: async () => [], resolveVisitorRoles: async () => [] } };
}
const denied = (status: number) => ({ decision: "respond", status });

test("reject malformed metadata and reserved targets before database access", async () => {
  const d = fixture();
  for (const patch of [{host:"a@b.org"}, {host:env.LOGIN_DOMAIN}, {host:"127.0.0.1"},
    {body:"x"}, {appSession:"a; b"}, {embedToken:"a\nb"}, {method:"CONNECT"},
    ...["//evil.org","/a/../b","/%69nternal/x","/a%2fb","/a;b","/a#x","/internal",
      "/internal/health","/__teamclu/action/a","/__teamclu/sdk.js","/__teamclu/auth/callback",
      "/__teamclu/auth/logout"].map(requestTarget => ({requestTarget}))]) {
    const out = await authorizeAppRequest({...input,...patch},d);
    assert.ok(out.decision === "respond" && [400,404].includes(out.status),JSON.stringify(patch));
  }
  assert.deepEqual(d.calls, []);
});
test("unbind and domain mismatch never produce a credential", async () => {
  for (const row of [null,{...app,customDomainVerifiedAt:null},{...app,customDomain:"other.example.org"}]) {
    const d = fixture(row);
    assert.deepEqual(await authorizeAppRequest(input,d),denied(404));
    assert.deepEqual(d.calls,[host]);
  }
});
test("allow only after validating the private origin, for each request", async () => {
  const d = fixture();
  for (const method of ["GET","POST"]) {
    const out = await authorizeAppRequest({...input,method},d);
    assert.equal(out.decision,"allow");
    if (out.decision !== "allow") throw Error("missing decision");
    assert.equal(out.identity,null);
    assert.equal(out.originHost,origin);
    const claims = decodeJwt(out.originAuthorization.slice(7));
    assert.equal(claims.appId,app.id);
    assert.equal(claims.originHost,origin);
    assert.equal(claims.exp! - claims.iat!,60);
  }
  assert.deepEqual(d.calls,[host,app.fcEndpoint,host,app.fcEndpoint]);
});
test("login redirect preserves the verified return origin and query without issuing JWT",async () => {
  const d = fixture({...app,authMode:"platform"});
  const out = await authorizeAppRequest(input,d);
  assert.ok("location" in out);
  const url = new URL(out.location);
  assert.equal(url.host,env.LOGIN_DOMAIN);
  assert.equal(url.searchParams.get("r"),"https://"+host);
  assert.equal(url.searchParams.get("next"),input.requestTarget);
  assert.deepEqual(d.calls,[host]);
});
test("real session produces trusted identity and renewal",async () => {
  const session = await mintAppSession({sub:"user1",email:"a@example.org",appId:app.id},60);
  const out = await authorizeAppRequest({...input,appSession:session.token},fixture({...app,authMode:"platform"}));
  assert.ok(out.decision==="allow");
  assert.equal(out.identity?.userId,"user1");
  assert.match(out.renewalCookie!,/^__teamclu_app_session=/);
});
test("dependency failures do not expose credentials or trigger fallback",async () => {
  const fail = async (): Promise<never> => {throw Error("sensitive detail")};
  for (const d of [{...fixture(),lookup:fail},{...fixture(),verifyOrigin:fail},
    fixture({...app,fcEndpoint:"https://other.example.org"}),
    {...fixture(),env:{...env,APPS_FC_ORIGIN_MODE:"disabled"}}]) {
    assert.deepEqual(await authorizeAppRequest(input,d),denied(503));
  }
});

test("configured platform hosts stay reserved even with a stale binding", async () => {
  const d = fixture();
  d.env = { ...env, ...{ APPS_RESERVED_DOMAINS: host } };
  assert.deepEqual(await authorizeAppRequest(input,d),denied(404));
  assert.deepEqual(d.calls, []);
});
test("stopped apps and apps without deployments retain their HTTP status", async () => {
  for (const [fcStatus, status] of [["uninstalled",503],["draft",404]] as const) {
    const d = fixture({...app,fcStatus});
    assert.deepEqual(await authorizeAppRequest(input,d),denied(status));
    assert.deepEqual(d.calls,[host]);
  }
});

test("the original app-code alias remains available and an invalid session grants no access", async () => {
  const appCode = "a-k6dnbwjr2ydp";
  const request = { ...input, host: appCode + "." + env.APPS_PUBLIC_DOMAIN, appSession: "invalid" };
  const d = fixture({ ...app, appCode, usesAppCodeDomain: true, authMode: "platform" });
  const result = await authorizeAppRequest(request, d);
  assert.ok("location" in result);
  assert.equal(new URL(result.location).searchParams.get("r"), "https://" + request.host);
  assert.deepEqual(d.calls, [request.host]);
});

test("secondary environment cannot use the initial environment custom domain", async () => {
  const d = fixture({ ...app, environmentId: "secondary", initialEnvironmentId: "primary" });
  assert.deepEqual(await authorizeAppRequest(input, d), denied(404));
  assert.deepEqual(d.calls, [host]);
});
