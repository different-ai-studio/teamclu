import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { connect } from "node:tls";
import { decodeJwt } from "jose";
import { createApp } from "../src/app.js";
import { createGatewayListener } from "../src/lib/app-gateway/listener.js";

const dir = mkdtempSync(join(tmpdir(), "apps-mtls-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string) => join(dir, name);
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
openssl(
  "req",
  "-x509",
  "-newkey",
  "ec",
  "-pkeyopt",
  "ec_paramgen_curve:prime256v1",
  "-nodes",
  "-keyout",
  "ca.key",
  "-out",
  "ca.pem",
  "-subj",
  "/CN=test-ca",
  "-days",
  "2",
  "-addext",
  "basicConstraints=critical,CA:TRUE",
);
const client = "app-external-gateway.teamclu-dev.svc.cluster.local";
function issue(name: string, dns: string, days = "1") {
  openssl(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    name + ".key",
    "-out",
    name + ".csr",
    "-subj",
    "/CN=" + client,
  );
  writeFileSync(
    file(name + ".ext"),
    "subjectAltName=DNS:" +
      dns +
      "\nextendedKeyUsage=" +
      (name === "server" ? "serverAuth" : "clientAuth") +
      "\n",
  );
  if (days === "-1") {
    writeFileSync(file("index"), "");
    writeFileSync(file("serial"), "1234\n");
    writeFileSync(
      file("ca.cnf"),
      `[ca]
default_ca=issuer
[issuer]
database=index
serial=serial
new_certs_dir=.
certificate=ca.pem
private_key=ca.key
default_md=sha256
policy=policy
[policy]
commonName=supplied
`,
    );
    openssl(
      "ca",
      "-batch",
      "-config",
      "ca.cnf",
      "-startdate",
      "200101000000Z",
      "-enddate",
      "210101000000Z",
      "-in",
      name + ".csr",
      "-out",
      name + ".pem",
      "-extfile",
      name + ".ext",
    );
  } else
    openssl(
      "x509",
      "-req",
      "-in",
      name + ".csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      name + ".pem",
      "-days",
      days,
      "-extfile",
      name + ".ext",
    );
  return { cert: readFileSync(file(name + ".pem")), key: readFileSync(file(name + ".key")) };
}
issue("server", "auth.test");
const valid = issue("valid", client);
const wrong = issue("wrong", "other.teamclu-dev.svc.cluster.local");
const prod = issue("prod", client.replace("-dev", "-prod"));
const wildcard = issue("wildcard", "*.teamclu-dev.svc.cluster.local");
const expired = issue("expired", client, "-1");
openssl(
  "x509",
  "-req",
  "-in",
  "valid.csr",
  "-signkey",
  "valid.key",
  "-out",
  "untrusted.pem",
  "-days",
  "1",
  "-extfile",
  "valid.ext",
);
const untrusted = { cert: readFileSync(file("untrusted.pem")), key: valid.key };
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
  APPS_GATEWAY_AUTH_NAMESPACE: "teamclu-dev",
  APPS_GATEWAY_AUTH_CERT_FILE: file("server.pem"),
  APPS_GATEWAY_AUTH_KEY_FILE: file("server.key"),
  APPS_GATEWAY_AUTH_CA_FILE: file("ca.pem"),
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
test("disabled by default and rejects incomplete explicit settings", () => {
  assert.equal(createGatewayListener({}, deps), null);
  for (const patch of [
    { APPS_GATEWAY_AUTH_NAMESPACE: "" },
    { APPS_GATEWAY_AUTH_CA_FILE: "" },
    { APPS_GATEWAY_AUTH_PORT: "9000" },
    { APPS_GATEWAY_AUTH_ENABLED: "yes" },
    { APPS_GATEWAY_AUTH_KEY_FILE: file("wrong.key") },
    { APPS_GATEWAY_AUTH_CERT_FILE: file("expired.pem"), APPS_GATEWAY_AUTH_KEY_FILE: file("expired.key") },
    { APPS_GATEWAY_AUTH_CA_FILE: file("server.pem") },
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

// Run Node's TLS + HTTP parsers without requiring a TCP bind in the sandbox.
async function send(
  credentials: typeof valid | null,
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
  local.on("error", () => {});
  let accepted = false;
  server.once("secureConnection", () => {
    accepted = true;
  });
  server.emit("connection", remote);
  const socket = connect({
    socket: local,
    servername: "auth.test",
    ca: readFileSync(file("ca.pem")),
    ...credentials,
  });
  let timer: NodeJS.Timeout;
  try {
    return await new Promise<string>((resolve, reject) => {
      let reply = "";
      timer = setTimeout(() => reject(Error("TLS timeout")), 3000);

      server.once("tlsClientError", (err) => {
        if (accepted) reject(err);
        else resolve("TLS rejected");
      });
      socket.on("end", () => {
        resolve(accepted ? reply : "TLS rejected");
      });
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        reply += chunk;
      });
      socket.on("secureConnect", () => {
        const n = Buffer.byteLength(data);
        const size = chunked ? "Transfer-Encoding: chunked" : "Content-Length: " + n;
        socket.write(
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
    });
  } finally {
    clearTimeout(timer);
    socket.destroy();
    remote.destroy();
    local.destroy();
    server.close();
  }
}
test("verified service gets a no-store decision from the real authorizer", async () => {
  calls.length = 0;
  const reply = await send(valid);
  assert.match(reply, /^HTTP\/1.1 200/);
  assert.match(reply, /cache-control: no-store/i);
  assert.deepEqual(JSON.parse(reply.split("\r\n\r\n")[1]), { decision: "respond", status: 404 });
  assert.deepEqual(calls, ["fin.example.org"]);
});
test("missing, untrusted and expired certificates fail TLS, wrong identities never reach lookup", async () => {
  calls.length = 0;
  for (const cred of [null, expired, untrusted]) {
    assert.equal(await send(cred), "TLS rejected");
  }
  for (const cred of [wrong, prod, wildcard]) assert.match(await send(cred), /^HTTP\/1.1 403/);
  assert.deepEqual(calls, []);
});
test("only exact bounded JSON requests are accepted", async () => {
  calls.length = 0;
  assert.match(await send(valid, body, path + "?a"), /^HTTP\/1.1 404/);
  assert.match(await send(valid, body, path, "PUT"), /^HTTP\/1.1 405/);
  assert.match(await send(valid, body, path, "POST", "text/plain"), /^HTTP\/1.1 415/);
  assert.match(await send(valid, "{"), /^HTTP\/1.1 400/);
  for (const chunked of [true, false]) {
    assert.match(
      await send(valid, " ".repeat(32769), path, "POST", "application/json", chunked),
      /^HTTP\/1.1 413/,
    );
  }
  assert.deepEqual(calls, []);
});

test("authorized service receives an origin token only after private origin verification", async () => {
  const origin = "demo.cn-hangzhou-vpc.fcapp.run";
  let verified = "";
  const result = await send(valid, body, path, "POST", "application/json", false, {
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
