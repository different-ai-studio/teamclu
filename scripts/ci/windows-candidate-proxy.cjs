"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const { pipeline } = require("node:stream");

const host = "teamclaw.ucar.cc";
const feed = "https://" + host + "/beta/latest.json";

function validatedPaths(info) {
  assert.equal(info.public_feed, feed);
  assert.match(info.version, /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/);
  for (const sha of [info.candidate_sha256, info.installer_sha256]) {
    assert.match(sha, /^[0-9a-f]{64}$/);
  }
  const candidate = `/beta/candidates/sha256-${info.candidate_sha256}/latest.json`;
  const installer = `/beta/v${info.version}/sha256-${info.installer_sha256}/TeamClu_${info.version}_x64-setup.exe`;
  assert.equal(info.candidate_url, `https://${host}${candidate}`);
  assert.equal(info.installer_url, `https://${host}${installer}`);
  return { candidate, installer };
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_UPSTREAM_ATTEMPTS = 3;

function candidateHandler(info, audit, get = https.get, onError = () => {}, retryDelayMs = 1000) {
  const { candidate, installer } = validatedPaths(info);
  return (req, res) => {
    const manifestRequest = req.url === "/beta/latest.json";
    const assetRequest = req.url === installer;
    if (req.method !== "GET" || ![host, host + ":443"].includes(req.headers.host) ||
        !req.headers["user-agent"]?.startsWith("teamclu-updater/") || !(manifestRequest || assetRequest)) {
      onError({
        kind: "client-rejected",
        method: req.method,
        host: req.headers.host || "",
        url: req.url || "",
        userAgent: req.headers["user-agent"] || "",
      });
      res.writeHead(404).end();
      return;
    }
    const selected = manifestRequest ? candidate : installer;
    const upstreamUrl = `https://${host}${selected}`;
    const timeout = manifestRequest ? 12_000 : 60_000;
    let settled = false;
    let retryTimer = null;

    const finishError = () => {
      if (settled) return;
      settled = true;
      if (res.headersSent) res.destroy();
      else if (!res.writableEnded) res.writeHead(502).end();
    };

    req.on("close", () => {
      if (retryTimer) clearTimeout(retryTimer);
    });

    const attemptFetch = (attempt) => {
      if (settled || res.destroyed || res.writableEnded) return;
      let retryScheduled = false;
      const scheduleRetry = (details) => {
        if (retryScheduled || settled || res.destroyed || res.writableEnded) return;
        onError({ ...details, attempt, maxAttempts: MAX_UPSTREAM_ATTEMPTS, upstreamUrl });
        if (attempt < MAX_UPSTREAM_ATTEMPTS && !res.headersSent) {
          retryScheduled = true;
          const delay = retryDelayMs * attempt;
          if (delay <= 0) attemptFetch(attempt + 1);
          else retryTimer = setTimeout(() => attemptFetch(attempt + 1), delay);
        } else {
          finishError();
        }
      };

      const upstream = get(upstreamUrl, {
        timeout,
        agent: false,
        family: 4,
        headers: {
          "Accept-Encoding": "identity",
          "User-Agent": "teamclu-release-gate/1",
        },
      }, (response) => {
        if (response.statusCode !== 200 || response.headers["content-encoding"]) {
          response.resume();
          const retryable = !response.headers["content-encoding"] && RETRYABLE_STATUSES.has(response.statusCode);
          if (retryable) {
            scheduleRetry({
              kind: "upstream-status",
              statusCode: response.statusCode,
              contentEncoding: response.headers["content-encoding"] || null,
            });
          } else {
            onError({
              kind: response.headers["content-encoding"] ? "upstream-encoded" : "upstream-status",
              attempt,
              maxAttempts: MAX_UPSTREAM_ATTEMPTS,
              upstreamUrl,
              statusCode: response.statusCode,
              contentEncoding: response.headers["content-encoding"] || null,
            });
            finishError();
          }
          return;
        }
        if (manifestRequest) {
          const chunks = [];
          let size = 0;
          response.on("error", (err) => {
            scheduleRetry({ kind: "upstream-response-error", code: err?.code || null, message: err?.message || String(err) });
          });
          response.on("data", (chunk) => {
            size += chunk.length;
            if (size > 128 * 1024) response.destroy(new Error("Candidate manifest exceeds size limit"));
            else chunks.push(chunk);
          });
          response.on("end", () => {
            if (retryScheduled || settled) return;
            const data = Buffer.concat(chunks);
            const sha256 = crypto.createHash("sha256").update(data).digest("hex");
            if (sha256 !== info.candidate_sha256) {
              onError({
                kind: "candidate-sha256-mismatch",
                attempt,
                upstreamUrl,
                expectedSha256: info.candidate_sha256,
                actualSha256: sha256,
                bytes: data.length,
              });
              finishError();
              return;
            }
            settled = true;
            audit({ kind: "candidate-manifest", sha256, upstreamUrl });
            res.writeHead(200, { "Content-Type": "application/json", "Content-Length": data.length });
            res.end(data);
          });
          return;
        }
        const sha = crypto.createHash("sha256");
        response.on("data", (chunk) => sha.update(chunk));
        const headers = { "Content-Type": "application/octet-stream" };
        if (response.headers["content-length"]) headers["Content-Length"] = response.headers["content-length"];
        settled = true;
        res.writeHead(200, headers);
        pipeline(response, res, (error) => {
          if (error) {
            onError({ kind: "installer-stream-error", attempt, upstreamUrl, code: error?.code || null, message: error?.message || String(error) });
          } else {
            audit({ kind: "candidate-installer", sha256: sha.digest("hex"), upstreamUrl });
          }
        });
      });
      upstream.on("timeout", () => upstream.destroy(new Error("Candidate CDN request timed out")));
      upstream.on("error", (err) => {
        scheduleRetry({
          kind: "upstream-request-error",
          code: err?.code || null,
          message: err?.message || String(err),
        });
      });
    };

    attemptFetch(1);
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function startProxy(info, certificate, audit, get, onError, retryDelayMs) {
  const tlsServer = https.createServer(certificate, candidateHandler(info, audit, get, onError, retryDelayMs));
  const tlsPort = await listen(tlsServer);
  const proxy = http.createServer((_, res) => res.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    if (req.url !== `${host}:443`) {
      if (onError) onError({ kind: "connect-rejected", target: req.url || "" });
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const tunnel = net.createConnection(tlsPort, "127.0.0.1");
    tunnel.on("error", () => client.destroy());
    client.on("close", () => tunnel.destroy());
    tunnel.on("close", () => client.destroy());
    tunnel.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) tunnel.write(head);
      client.pipe(tunnel).pipe(client);
    });
  });
  const port = await listen(proxy);
  return { url: `http://127.0.0.1:${port}`, proxy, tlsServer };
}

function certificates(directory, openssl) {
  const run = (args) => execFileSync(openssl, args, { cwd: directory, stdio: "pipe" });
  fs.writeFileSync(path.join(directory, "leaf.ext"), [
    "basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth", `subjectAltName=DNS:${host}`, "",
  ].join("\n"));
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
       "-subj", "/CN=TeamClu isolated release test CA",
       "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
       "-addext", "keyUsage=critical,keyCertSign,cRLSign",
       "-addext", `nameConstraints=critical,permitted;DNS:${host}`,
       "-keyout", "ca.key", "-out", "ca.pem"]);
  run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${host}`,
       "-keyout", "leaf.key", "-out", "leaf.csr"]);
  run(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
       "-CAcreateserial", "-out", "leaf.pem", "-days", "1", "-sha256", "-extfile", "leaf.ext"]);
  fs.unlinkSync(path.join(directory, "ca.key"));
  const key = fs.readFileSync(path.join(directory, "leaf.key"));
  fs.unlinkSync(path.join(directory, "leaf.key"));
  return { key, cert: fs.readFileSync(path.join(directory, "leaf.pem")) };
}

async function main() {
  const [infoFile, directory, openssl] = process.argv.slice(2);
  const info = JSON.parse(fs.readFileSync(infoFile, "utf8"));
  const certificate = certificates(directory, openssl);
  const audit = (entry) => fs.appendFileSync(path.join(directory, "route.jsonl"), JSON.stringify(entry) + "\n");
  const onError = (entry) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    fs.appendFileSync(path.join(directory, "proxy-errors.jsonl"), line + "\n");
    console.error(`[candidate-proxy] ${line}`);
  };
  const { url } = await startProxy(info, certificate, audit, undefined, onError);
  fs.writeFileSync(path.join(directory, "proxy-url.txt"), url);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { certificates, startProxy };
