import { test } from "node:test";
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { decodeJwt } from "jose";
import { createApp } from "../src/app.js";
import { createGatewayListener } from "../src/lib/app-gateway/listener.js";

const env = {
  APPS_REGION: "cn-hangzhou",
  LOGIN_DOMAIN: "login.apps.example.org",
  APPS_PUBLIC_DOMAIN: "apps.example.org",
  APPS_FC_ORIGIN_MODE: "private-trigger-jwt",
  APPS_FC_ROUTE_DOMAIN: "origin.example.org",
  APPS_FC_ORIGIN_KEYRING: JSON.stringify({
    active: { version: "v1", key: Buffer.alloc(32, 1).toString("base64url") },
  }),

  APPS_GATEWAY_AUTH_ENABLED: "true",
};
const path = "/internal/app-gateway/authorize";
const body = JSON.stringify({ host: "fin.example.org", method: "GET", requestTarget: "/", requestId: "req" });
const calls: string[] = [];
const deps = {
  lookup: async (host: string) => {
    calls.push(host);
    return null;
  },
  gate: { resolveRoleIdentities: async () => [], resolveVisitorRoles: async () => [] },
};
test("disabled by default and rejects invalid settings and port collisions", () => {
  assert.equal(createGatewayListener({}, deps), null);
  const listener = createGatewayListener(env, deps)!;
  assert.equal(listener.port, 9001);
  listener.server.close();
  for (const patch of [
    { APPS_GATEWAY_AUTH_PORT: "9000" },
    { PORT: "9001" },
    { APPS_GATEWAY_AUTH_PORT: "0" },
    { APPS_GATEWAY_AUTH_ENABLED: "yes" },
  ]) {
    assert.throws(() => createGatewayListener({ ...env, ...patch }, deps));
  }
});
test("public listener never dispatches the private endpoint to an app", async () => {
  const app = createApp({
    createRepository: () => ({}),
    createAuthRepository: () => ({}),
    lookupVanityApp: deps.lookup,
  } as any);
  calls.length = 0;
  const r = await app.request("https://fin.example.org" + path, { method: "POST", body });
  assert.equal(r.status, 404);
  assert.deepEqual(calls, []);
});

// Run Node's HTTP parser without requiring a TCP bind in the sandbox.
async function send(
  data = body,
  target = path,
  method = "POST",
  type = "application/json",
  chunked = false,
  service: Parameters<typeof createGatewayListener>[1] = deps,
) {
  const { server } = createGatewayListener(env, service)!;
  const [remote, local] = duplexPair();
  remote.on("error", () => {});
  server.emit("connection", remote);
  let timer: NodeJS.Timeout;
  try {
    return await new Promise<string>((resolve, reject) => {
      let reply = "";
      timer = setTimeout(() => reject(Error("HTTP timeout")), 3000);
      local.on("end", () => resolve(reply));
      local.on("error", reject);
      local.on("data", (chunk) => {
        reply += chunk;
      });
      const n = Buffer.byteLength(data);
      const size = chunked ? "Transfer-Encoding: chunked" : "Content-Length: " + n;
      local.write(
        method +
          " " +
          target +
          " HTTP/1.1\r\nHost: auth.test\r\nConnection: close\r\nContent-Type: " +
          type +
          "\r\n" +
          size +
          "\r\n\r\n" +
          (chunked ? n.toString(16) + "\r\n" + data + "\r\n0\r\n\r\n" : data),
      );
    });
  } finally {
    clearTimeout(timer);
    remote.destroy();
    local.destroy();
    server.close();
  }
}
test("plain HTTP client gets a no-store decision from the real authorizer", async () => {
  calls.length = 0;
  const reply = await send();
  assert.match(reply, /^HTTP\/1.1 200/);
  assert.match(reply, /cache-control: no-store/i);
  assert.deepEqual(JSON.parse(reply.split("\r\n\r\n")[1]), { decision: "respond", status: 404 });
  assert.deepEqual(calls, ["fin.example.org"]);
});
test("only exact bounded JSON requests are accepted", async () => {
  calls.length = 0;
  assert.match(await send(body, path + "?a"), /^HTTP\/1.1 404/);
  assert.match(await send(body, path, "PUT"), /^HTTP\/1.1 405/);
  assert.match(await send(body, path, "POST", "text/plain"), /^HTTP\/1.1 415/);
  assert.match(await send("{"), /^HTTP\/1.1 400/);
  for (const chunked of [true, false]) {
    assert.match(await send(" ".repeat(32769), path, "POST", "application/json", chunked), /^HTTP\/1.1 413/);
  }
  assert.deepEqual(calls, []);
});

test("HTTP client receives an origin token only after private origin verification", async () => {
  const origin = "demo.cn-hangzhou-vpc.fcapp.run";
  let verified = "";
  const result = await send(body, path, "POST", "application/json", false, {
    gate: deps.gate,
    lookup: async (host) => ({
      id: "11111111-2222-4333-8444-555555555555",
      slug: "finance",
      fcEndpoint: "https://" + origin,
      fcStatus: "live",
      orgId: null,
      authMode: "none",
      authScope: "all",
      authAudience: "any",
      authRules: [],
      customDomain: host,
      customDomainVerifiedAt: "2027-01-01",
    }),
    verifyOrigin: async (endpoint) => {
      verified = endpoint;
    },
  });
  assert.match(result, /^HTTP\/1.1 200/);
  assert.match(result, /cache-control: no-store/i);
  const decision = JSON.parse(result.split("\r\n\r\n")[1]);
  assert.equal(verified, "https://" + origin);
  assert.equal(decision.decision, "allow");
  assert.equal(decodeJwt(decision.originAuthorization.slice(7)).originHost, origin);
});
