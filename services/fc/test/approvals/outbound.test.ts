import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBlockedAddress, readAllowedHosts, sendHttps } from "../../src/lib/approvals/outbound.js";

test("private, loopback, link-local and metadata addresses are blocked", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254",
    "100.100.100.200", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "203.0.113.10", "2001:4860:4860::8888"]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("IPv4-mapped and expanded IPv6 forms are blocked as their IPv4 equivalents", () => {
  for (const ip of [
    "::ffff:7f00:1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:0:0:1",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "::",
    "[::1]",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  assert.equal(isBlockedAddress("::ffff:808:808"), false, "::ffff:808:808");
  assert.equal(isBlockedAddress("not-an-ip"), true, "not-an-ip");
});

test("the allow list is read from the environment", () => {
  assert.deepEqual(
    [...readAllowedHosts({ APPROVAL_EGRESS_ALLOW_HOSTS: " CRM.internal , erp.internal " })],
    ["crm.internal", "erp.internal"],
  );
});

test("plain http is refused before anything is sent", async () => {
  await assert.rejects(
    sendHttps({ url: "http://example.com/a", method: "GET", headers: {} }),
    (err: any) => err.kind === "not_sent",
  );
});

test("a host resolving to loopback is blocked", async () => {
  await assert.rejects(
    sendHttps({ url: "https://localhost/a", method: "GET", headers: {} }),
    (err: any) => err.kind === "blocked",
  );
});

test("IPv6 URL literals are blocked before connect", async () => {
  for (const url of ["https://[::1]/", "https://[fd00::1]/", "https://[fe80::1]/", "https://[::]/"]) {
    await assert.rejects(
      sendHttps({ url, method: "GET", headers: {} }),
      (err: any) => err.kind === "blocked",
      url,
    );
  }
});

test("IPv4-mapped IPv6 URL literals are blocked before connect", async () => {
  await assert.rejects(
    sendHttps({ url: "https://[::ffff:127.0.0.1]/", method: "GET", headers: {} }),
    (err: any) => err.kind === "blocked",
  );
});

test("IPv4 URL literals are blocked before connect", async () => {
  for (const url of ["https://127.0.0.1/", "https://10.0.0.1/"]) {
    await assert.rejects(
      sendHttps({ url, method: "GET", headers: {} }),
      (err: any) => err.kind === "blocked",
      url,
    );
  }
});

function makeCert() {
  const dir = mkdtempSync(join(tmpdir(), "approval-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore" });
  const cert = readFileSync(certPath);
  return { key: readFileSync(keyPath), cert, ca: cert };
}

function listenHttps(
  cert: { key: Buffer; cert: Buffer },
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void>; server: https.Server }> {
  const server = https.createServer({ key: cert.key, cert: cert.cert }, handler);
  server.keepAliveTimeout = 30_000;
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      resolve({
        port: addr.port,
        server,
        close: () =>
          new Promise((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

const loopback = { allowedHosts: new Set(["127.0.0.1"]) };

test("a reused keep-alive socket that hangs after the request is uncertain", { timeout: 8000 }, async () => {
  const tls = makeCert();
  let hits = 0;
  const hung: import("node:http").ServerResponse[] = [];
  const srv = await listenHttps(tls, (req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    hung.push(res);
  });
  const agent = new https.Agent({ keepAlive: true, ca: tls.ca, maxSockets: 1 });
  const opts = { ...loopback, timeoutMs: 400, ca: tls.ca, agent };
  try {
    const first = await sendHttps(
      { url: `https://127.0.0.1:${srv.port}/one`, method: "GET", headers: {} },
      opts,
    );
    assert.equal(first.status, 200);
    await assert.rejects(
      sendHttps({ url: `https://127.0.0.1:${srv.port}/two`, method: "PATCH", headers: {} }, opts),
      (err: any) => err.kind === "uncertain",
    );
    assert.equal(hits, 2, "the hung request must have reached the server");
  } finally {
    for (const res of hung) res.destroy();
    agent.destroy();
    await srv.close();
  }
});

test("a failure before TLS completes is not_sent", { timeout: 5000 }, async () => {
  const sockets = new Set<net.Socket>();
  const plain = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port: number = await new Promise((resolve, reject) => {
    plain.listen(0, "127.0.0.1", () => {
      const addr = plain.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      resolve(addr.port);
    });
  });
  try {
    await assert.rejects(
      sendHttps(
        { url: `https://127.0.0.1:${port}/x`, method: "GET", headers: {} },
        { ...loopback, timeoutMs: 400 },
      ),
      (err: any) => err.kind === "not_sent",
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => plain.close((err) => (err ? reject(err) : resolve())));
  }
});

test("a drip-fed response that exceeds the wall-clock deadline is uncertain", { timeout: 8000 }, async () => {
  const tls = makeCert();
  const srv = await listenHttps(tls, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    const drip = setInterval(() => {
      if (res.destroyed) {
        clearInterval(drip);
        return;
      }
      res.write("x");
    }, 80);
    res.on("close", () => clearInterval(drip));
  });
  try {
    const started = Date.now();
    await assert.rejects(
      sendHttps(
        { url: `https://127.0.0.1:${srv.port}/drip`, method: "GET", headers: {} },
        { ...loopback, timeoutMs: 250, ca: tls.ca },
      ),
      (err: any) => err.kind === "uncertain",
    );
    assert.ok(Date.now() - started < 1500, "the deadline must fire even while bytes keep arriving");
  } finally {
    await srv.close();
  }
});

test("a body over 64 KB is truncated", { timeout: 5000 }, async () => {
  const tls = makeCert();
  const srv = await listenHttps(tls, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("a".repeat(70_000));
  });
  try {
    const out = await sendHttps(
      { url: `https://127.0.0.1:${srv.port}/big`, method: "GET", headers: {} },
      { ...loopback, timeoutMs: 2000, ca: tls.ca },
    );
    assert.equal(out.status, 200);
    assert.equal(out.truncated, true);
    assert.ok(out.body.length <= 65_536);
  } finally {
    await srv.close();
  }
});

test("a 3xx response is not followed", { timeout: 5000 }, async () => {
  const tls = makeCert();
  let hits = 0;
  const srv = await listenHttps(tls, (req, res) => {
    hits += 1;
    if (req.url === "/from") {
      res.writeHead(302, { Location: "/to" });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end("followed");
  });
  try {
    const out = await sendHttps(
      { url: `https://127.0.0.1:${srv.port}/from`, method: "GET", headers: {} },
      { ...loopback, timeoutMs: 2000, ca: tls.ca },
    );
    assert.equal(out.status, 302);
    assert.equal(hits, 1);
  } finally {
    await srv.close();
  }
});

test("a reset mid-body is not treated as a finished 2xx", { timeout: 5000 }, async () => {
  const tls = makeCert();
  const srv = await listenHttps(tls, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"partial":');
    res.destroy();
  });
  try {
    await assert.rejects(
      sendHttps(
        { url: `https://127.0.0.1:${srv.port}/cut`, method: "PATCH", headers: {} },
        { ...loopback, timeoutMs: 2000, ca: tls.ca },
      ),
      (err: any) => err.kind === "uncertain",
    );
  } finally {
    await srv.close();
  }
});
