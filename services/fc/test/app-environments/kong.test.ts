import assert from "node:assert/strict";
import test from "node:test";
import { verifyGateways, type ApiEvidence } from "../../src/lib/app-environments/api.js";
import { verifyKongConfig } from "../../src/lib/app-environments/kong.js";
import { compileKongRoute } from "../../src/lib/app-api/kong-route-spec.js";
import { appJwtSigningKey } from "../../src/lib/app-api/runtime-types.js";
import { DEV_KONG_ADMIN_ORIGIN } from "../../src/lib/app-api/direct-kong-admin.js";

const [a, b, gateway, teamId, routeId, attemptId, other] = Array.from(
  { length: 7 },
  (_, i) => "00000000-0000-0000-00a1-00000000000" + i,
);
const edge = {
  gatewayId: gateway,
  routeId,
  providerAppId: b,
  method: "GET",
  path: "/internal/api/v1/items",
  enabled: true,
  intended: [a, other],
  actual: [a],
};
const evidence: ApiEvidence = {
  appId: a,
  appIds: [a, b, other],
  state: "ready",
  revision: "a".repeat(64),
  staged: true,
  gateways: [gateway],
  edges: [edge],
};
const target = {
  teamId,
  gatewayHost: "app.qa-app-api.dev.teamclu.cn",
  attemptId,
  fcEndpoint: "https://upstream.example.com",
  callerAppIds: [a],
};
const spec = compileKongRoute({
  environmentId: gateway,
  teamId,
  targetAppId: b,
  gatewayHost: target.gatewayHost,
  attemptId,
  upstreamOrigin: target.fcEndpoint,
  method: edge.method,
  path: edge.path,
  fcOriginAuth: true,
  callerAppIds: [a],
  ...appJwtSigningKey(b),
});

function fixture() {
  const { name, tags } = spec.route;
  const route = { ...spec.route, id: "route", service: { id: "service" } };
  const { url, ...service } = spec.service;
  const endpoints = new Map<string, any>([
    ["/routes", { data: [route] }],
    ["/routes/" + name, route],
    ["/routes/" + name + "/plugins", { data: [] }],
    [
      "/services/" + name,
      {
        ...service,
        id: "service",
        enabled: true,
        protocol: "https",
        host: new URL(url).hostname,
        port: 443,
        path: null,
      },
    ],
    [
      "/services/" + name + "/plugins",
      {
        data: spec.plugins.map((p) => ({
          ...structuredClone(p),
          id: p.name,
          service: { id: "service" },
        })),
      },
    ],
    ["/consumers/" + a, { username: a, id: "consumer", tags }],
    ["/consumers/" + a + "/plugins", { data: [] }],
    ["/acls", { data: [{ group: "app-" + a, consumer: { id: "consumer" }, tags }] }],
  ]);
  const run = (rows = [evidence, { ...evidence, appId: b }], enabled = true) =>
    verifyKongConfig(gateway, rows, enabled ? new Map([[b, target]]) : new Map(), async (url, init) => {
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(new URL(url).origin, DEV_KONG_ADMIN_ORIGIN);
      const parsed = new URL(url);
      const path = parsed.pathname === "/acls" ? parsed.pathname + parsed.search : parsed.pathname;
      if (!endpoints.has(path)) throw Error("Unexpected request " + path);
      return Response.json(endpoints.get(path));
    });
  return { endpoints, route, run };
}

test("a1_kong no associations skip remote reads, unsupported deployments and pending rows fail closed", async () => {
  await verifyGateways("prod", [{ ...evidence, gateways: [], edges: [] }]);
  await assert.rejects(verifyGateways("prod", [evidence]));
  await assert.rejects(verifyGateways("dev", [{ ...evidence, gateways: [gateway, other] }]));
  await assert.rejects(verifyGateways("dev", [{ ...evidence, state: "wait", gateways: [], edges: [] }]));
});

test("a1_kong partial ACL, route drift, extra group members and missing service fail closed", async () => {
  await fixture().run();
  const path = "/services/" + spec.service.name;
  for (const change of [
    (f: ReturnType<typeof fixture>) =>
      f.endpoints.get(path + "/plugins").data[1].config.allow.push("app-" + other),
    (f: ReturnType<typeof fixture>) => (f.route.expression = "true"),
    (f: ReturnType<typeof fixture>) => f.endpoints.delete(path),
    (f: ReturnType<typeof fixture>) =>
      f.endpoints.get("/acls").data.push({ group: "app-" + a, consumer: { id: "foreign" } }),
    (f: ReturnType<typeof fixture>) => (f.endpoints.get("/acls").next = "https://other.invalid"),
    (f: ReturnType<typeof fixture>) => (f.endpoints.get("/routes").data = []),
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
  }
});

test("a1_kong disabled or empty gateway rejects any unexpected live managed route", async () => {
  for (const edges of [[], [{ ...edge, enabled: false, actual: [] }]]) {
    const f = fixture();
    const rows = [{ ...evidence, edges }];
    await assert.rejects(f.run(rows, false));
    f.route.expression = 'http.method == "GET" && http.method == "POST"';
    await f.run(rows, false);
    f.endpoints.set("/routes", { data: [] });
    await f.run(rows, false);
  }
});

test("a1_kong scans every ACL page and refuses conflicts between snapshots", async () => {
  const { endpoints, run } = fixture();
  const acl = endpoints.get("/acls");
  endpoints.set("/acls", { data: [], next: "/acls?offset=a%2Bb", offset: "a+b" });
  endpoints.set("/acls?offset=a%2Bb", acl);
  await run();
  await assert.rejects(run([evidence], false));
  const disabled = { ...evidence, edges: [{ ...edge, actual: [], enabled: false }] };
  await assert.rejects(run([disabled]));
  await assert.rejects(run([disabled, evidence]));
  endpoints.set("/acls?offset=a%2Bb", { data: [] });
  await assert.rejects(run());
});

test("a1_kong requires an explicitly enabled service bound to the exact upstream", async () => {
  for (const patch of [
    { enabled: false },
    { enabled: undefined },
    { enabled: "true" },
    { host: "other.example.com" },
    { name: "other" },
  ]) {
    const { endpoints, run } = fixture();
    Object.assign(endpoints.get("/services/" + spec.service.name), patch);
    await assert.rejects(run(), JSON.stringify(patch));
  }
});

test("a1_kong rejects conflicting consumer ownership, overrides and incomplete plugin pages", async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) =>
      (f.endpoints.get("/consumers/" + a).tags = [...spec.route.tags, "teamclu-app-api-env-" + other]),
    (f: ReturnType<typeof fixture>) =>
      f.endpoints.get("/consumers/" + a + "/plugins").data.push({ name: "acl" }),
    (f: ReturnType<typeof fixture>) => (f.endpoints.get("/consumers/" + a + "/plugins").offset = "next"),
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
  }
});
