"use strict";

const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const { pipeline } = require("node:stream");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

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
const MAX_MANIFEST_BYTES = 128 * 1024;

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function downloadWithCurl(url, destPath, maxTimeSec, curlBin) {
  const bin = curlBin || (process.platform === "win32" ? "curl.exe" : "curl");
  const args = [
    "--fail", "--silent", "--show-error",
    "--proto", "=https",
    "--connect-timeout", "20",
    "--max-time", String(maxTimeSec),
    "--retry", "3",
    "--retry-all-errors",
    "--retry-delay", "2",
    "--user-agent", "teamclu-release-gate/1",
    "-H", "Accept-Encoding: identity",
    ...(process.platform === "win32" ? ["--ssl-no-revoke"] : []),
    "--output", destPath,
    "--write-out", '{"http_code":%{http_code},"remote_ip":"%{remote_ip}","dns_s":%{time_namelookup},"connect_s":%{time_connect},"tls_s":%{time_appconnect},"total_s":%{time_total},"bytes":%{size_download}}',
    url,
  ];
  const { stdout } = await execFileAsync(bin, args, { timeout: (maxTimeSec + 30) * 1000 });
  return stdout.trim();
}

function downloadWithNode(url, destPath, timeoutMs, get = https.get) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = get(url, {
      timeout: timeoutMs,
      agent: false,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 500,
      headers: {
        "Accept-Encoding": "identity",
        "User-Agent": "teamclu-release-gate/1",
      },
    }, (response) => {
      if (response.statusCode !== 200 || response.headers["content-encoding"]) {
        response.resume();
        fail(new Error(`Unexpected CDN response status=${response.statusCode} encoding=${response.headers["content-encoding"] || "none"}`));
        return;
      }
      const out = fs.createWriteStream(destPath);
      pipeline(response, out, (err) => {
        if (err) fail(err);
        else if (!settled) {
          settled = true;
          resolve({ statusCode: response.statusCode });
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Candidate CDN request timed out")));
    req.on("error", fail);
  });
}

async function fetchVerifiedAsset({ url, destPath, expectedSha256, maxBytes, maxTimeSec, onError, curlBin, get }) {
  try {
    const metrics = await downloadWithCurl(url, destPath, maxTimeSec, curlBin);
    console.error(`[candidate-proxy] prefetched via curl url=${url} metrics=${metrics}`);
  } catch (curlErr) {
    onError({
      kind: "prefetch-curl-error",
      upstreamUrl: url,
      code: curlErr?.code || null,
      message: (curlErr?.stderr || curlErr?.message || String(curlErr)).trim(),
    });
    let lastNodeErr = null;
    for (let attempt = 1; attempt <= MAX_UPSTREAM_ATTEMPTS; attempt++) {
      try {
        await downloadWithNode(url, destPath, Math.min(maxTimeSec, 45) * 1000, get);
        console.error(`[candidate-proxy] prefetched via node url=${url} attempt=${attempt}`);
        lastNodeErr = null;
        break;
      } catch (nodeErr) {
        lastNodeErr = nodeErr;
        onError({
          kind: "prefetch-node-error",
          attempt,
          maxAttempts: MAX_UPSTREAM_ATTEMPTS,
          upstreamUrl: url,
          code: nodeErr?.code || null,
          message: nodeErr?.message || String(nodeErr),
        });
      }
    }
    if (lastNodeErr) throw lastNodeErr;
  }

  const stat = fs.statSync(destPath);
  if (maxBytes && stat.size > maxBytes) {
    throw new Error(`Candidate asset exceeds size limit (${stat.size} > ${maxBytes}): ${url}`);
  }
  const actualSha256 = await sha256File(destPath);
  if (actualSha256 !== expectedSha256) {
    onError({
      kind: "candidate-sha256-mismatch",
      upstreamUrl: url,
      expectedSha256,
      actualSha256,
      bytes: stat.size,
    });
    throw new Error(`Candidate SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`);
  }
  return { size: stat.size, sha256: actualSha256 };
}

async function prefetchCandidateAssets(info, directory, onError = () => {}, curlBin, get = https.get) {
  validatedPaths(info);
  const manifestPath = path.join(directory, "prefetched-latest.json");
  const installerPath = path.join(directory, "prefetched-installer.exe");
  await fetchVerifiedAsset({
    url: info.candidate_url,
    destPath: manifestPath,
    expectedSha256: info.candidate_sha256,
    maxBytes: MAX_MANIFEST_BYTES,
    maxTimeSec: 60,
    onError,
    curlBin,
    get,
  });
  await fetchVerifiedAsset({
    url: info.installer_url,
    destPath: installerPath,
    expectedSha256: info.installer_sha256,
    maxTimeSec: 180,
    onError,
    curlBin,
    get,
  });
  return {
    manifestBuffer: fs.readFileSync(manifestPath),
    installerPath,
  };
}

function candidateHandler(info, audit, get = https.get, onError = () => {}, retryDelayMs = 1000, prefetched = null) {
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

    if (prefetched) {
      if (manifestRequest && prefetched.manifestBuffer) {
        const data = prefetched.manifestBuffer;
        const sha256 = crypto.createHash("sha256").update(data).digest("hex");
        if (sha256 !== info.candidate_sha256) {
          onError({
            kind: "candidate-sha256-mismatch",
            upstreamUrl,
            expectedSha256: info.candidate_sha256,
            actualSha256: sha256,
            bytes: data.length,
          });
          res.writeHead(502).end();
          return;
        }
        audit({ kind: "candidate-manifest", sha256, upstreamUrl });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": data.length });
        res.end(data);
        return;
      }
      if (assetRequest && prefetched.installerPath) {
        const stat = fs.statSync(prefetched.installerPath);
        const sha = crypto.createHash("sha256");
        const stream = fs.createReadStream(prefetched.installerPath);
        stream.on("data", (chunk) => sha.update(chunk));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": stat.size,
        });
        pipeline(stream, res, (error) => {
          if (error) {
            onError({ kind: "installer-stream-error", upstreamUrl, code: error?.code || null, message: error?.message || String(error) });
          } else {
            audit({ kind: "candidate-installer", sha256: sha.digest("hex"), upstreamUrl });
          }
        });
        return;
      }
    }

    const timeout = manifestRequest ? 25_000 : 120_000;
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
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 500,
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

async function startProxy(info, certificate, audit, get, onError, retryDelayMs, prefetched) {
  const tlsServer = https.createServer(
    certificate,
    candidateHandler(info, audit, get, onError, retryDelayMs, prefetched),
  );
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
  const prefetched = await prefetchCandidateAssets(info, directory, onError);
  const { url } = await startProxy(info, certificate, audit, undefined, onError, undefined, prefetched);
  fs.writeFileSync(path.join(directory, "proxy-url.txt"), url);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { certificates, prefetchCandidateAssets, startProxy };
