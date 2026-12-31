"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");
const { certificates, startProxy } = require("../ci/windows-candidate-proxy.cjs");

const exec = promisify(execFile);
const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const cdn = "https://teamclaw.ucar.cc";

test("the legacy HTTPS CONNECT route relays only the accepted candidate and its real asset response", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-candidate-proxy-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const upstreamDir = fs.mkdirSync(path.join(temp, "upstream"), { recursive: true });
  const proxyDir = fs.mkdirSync(path.join(temp, "proxy"), { recursive: true });
  const openssl = process.env.OPENSSL || "openssl";
  const proxyCertificate = certificates(proxyDir, openssl);
  const upstreamCertificate = certificates(upstreamDir, openssl);
  const proxyCa = path.join(proxyDir, "ca.pem");
  const upstreamCa = fs.readFileSync(path.join(upstreamDir, "ca.pem"));

  const asset = Buffer.from("Windows release fixture");
  const assetHash = digest(asset);
  const version = "0.4.1-beta.141";
  const assetPath = `/beta/v${version}/sha256-${assetHash}/TeamClu_${version}_x64-setup.exe`;
  const manifest = Buffer.from(JSON.stringify({
    version, platforms: { "windows-x86_64": { url: cdn + assetPath } },
  }));
  const manifestHash = digest(manifest);
  const manifestPath = `/beta/candidates/sha256-${manifestHash}/latest.json`;

  let serveAlteredManifest = false;
  const upstreamPaths = [];
  const upstream = https.createServer(upstreamCertificate, (request, response) => {
    upstreamPaths.push(request.url);
    if (request.url === manifestPath) response.end(serveAlteredManifest ? "{}" : manifest);
    else if (request.url === assetPath) response.end(asset);
    else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => upstream.once("listening", resolve));

  const audit = [];
  const info = {
    version, public_feed: cdn + "/beta/latest.json", candidate_url: cdn + manifestPath,
    candidate_sha256: manifestHash, installer_url: cdn + assetPath, installer_sha256: assetHash,
  };
  const proxy = await startProxy(info, proxyCertificate, (record) => audit.push(record),
    (url, options, onResponse) => https.get(url, {
      ...options, hostname: "127.0.0.1", port: upstream.address().port,
      servername: "teamclaw.ucar.cc", ca: upstreamCa,
    }, onResponse));
  t.after(async () => {
    for (const server of [proxy.proxy, proxy.tlsServer, upstream]) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const args = ["--fail", "--silent", "--show-error", "--max-time", "8",
    ...(process.platform === "win32" ? ["--ssl-no-revoke"] : []),
    "--noproxy", "", "--proxy", proxy.url, "--user-agent", "teamclu-updater/test"];
  const proxyGet = (url) => exec("curl", [...args, "--cacert", proxyCa, url]);

  await assert.rejects(exec("curl", [...args, "--cacert", path.join(upstreamDir, "ca.pem"), info.public_feed]));
  const servedManifest = await proxyGet(info.public_feed);
  const installerUrl = JSON.parse(servedManifest.stdout).platforms["windows-x86_64"].url;
  assert.equal((await proxyGet(installerUrl)).stdout, asset.toString());
  assert.deepEqual(upstreamPaths, [manifestPath, assetPath]);
  assert.deepEqual(audit.map(({ kind, sha256 }) => [kind, sha256]),
    [["candidate-manifest", manifestHash], ["candidate-installer", assetHash]]);

  await assert.rejects(proxyGet(cdn + "/beta/unrelated"));
  await assert.rejects(proxyGet("https://example.com/"));
  assert.deepEqual(upstreamPaths, [manifestPath, assetPath]);
  serveAlteredManifest = true;
  await assert.rejects(proxyGet(info.public_feed));
  assert.equal(audit.length, 2);
  serveAlteredManifest = false;

  if (process.env.TEAMCLU_REQWEST_PROBE) {
    const env = {
      ...process.env, HTTPS_PROXY: proxy.url, ALL_PROXY: proxy.url, NO_PROXY: "",
      SSL_CERT_FILE: proxyCa, SSL_CERT_DIR: "",
    };
    const exactClient = process.env.TEAMCLU_REQWEST_PROBE;
    await assert.rejects(exec(exactClient, [info.public_feed], {
      env: { ...env, SSL_CERT_FILE: path.join(upstreamDir, "ca.pem") },
    }));
    assert.equal((await exec(exactClient, [info.public_feed], { env })).stdout, asset.toString());
    assert.deepEqual(audit.slice(-2).map(({ kind }) => kind), ["candidate-manifest", "candidate-installer"]);
  }
});

test("transient upstream errors retry with happy-eyeballs + identity headers while tamper mismatches fail fast", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-candidate-proxy-retry-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const upstreamDir = fs.mkdirSync(path.join(temp, "upstream"), { recursive: true });
  const proxyDir = fs.mkdirSync(path.join(temp, "proxy"), { recursive: true });
  const openssl = process.env.OPENSSL || "openssl";
  const proxyCertificate = certificates(proxyDir, openssl);
  const upstreamCertificate = certificates(upstreamDir, openssl);
  const proxyCa = path.join(proxyDir, "ca.pem");
  const upstreamCa = fs.readFileSync(path.join(upstreamDir, "ca.pem"));

  const asset = Buffer.from("Retry fixture");
  const assetHash = digest(asset);
  const version = "0.4.1-beta.145";
  const assetPath = `/beta/v${version}/sha256-${assetHash}/TeamClu_${version}_x64-setup.exe`;
  const manifest = Buffer.from(JSON.stringify({
    version, platforms: { "windows-x86_64": { url: cdn + assetPath } },
  }));
  const manifestHash = digest(manifest);
  const manifestPath = `/beta/candidates/sha256-${manifestHash}/latest.json`;

  let upstreamCalls = 0;
  let mode = "transient-502";
  const seenOptions = [];
  const upstream = https.createServer(upstreamCertificate, (request, response) => {
    upstreamCalls += 1;
    if (request.url === manifestPath) {
      if (mode === "transient-502" && upstreamCalls === 1) {
        response.writeHead(502).end();
      } else if (mode === "tampered") {
        response.end("{}");
      } else {
        response.end(manifest);
      }
      return;
    }
    response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => upstream.once("listening", resolve));

  const audit = [];
  const errors = [];
  const info = {
    version, public_feed: cdn + "/beta/latest.json", candidate_url: cdn + manifestPath,
    candidate_sha256: manifestHash, installer_url: cdn + assetPath, installer_sha256: assetHash,
  };
  const proxy = await startProxy(
    info,
    proxyCertificate,
    (record) => audit.push(record),
    (url, options, onResponse) => {
      seenOptions.push(options);
      return https.get(url, {
        ...options, hostname: "127.0.0.1", port: upstream.address().port,
        servername: "teamclaw.ucar.cc", ca: upstreamCa,
      }, onResponse);
    },
    (err) => errors.push(err),
    0,
  );
  t.after(async () => {
    for (const server of [proxy.proxy, proxy.tlsServer, upstream]) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const args = ["--fail", "--silent", "--show-error", "--max-time", "8",
    ...(process.platform === "win32" ? ["--ssl-no-revoke"] : []),
    "--noproxy", "", "--proxy", proxy.url, "--user-agent", "teamclu-updater/test",
    "--cacert", proxyCa];

  const served = await exec("curl", [...args, info.public_feed]);
  assert.equal(JSON.parse(served.stdout).version, version);
  assert.equal(upstreamCalls, 2);
  assert.equal(seenOptions[0].autoSelectFamily, true);
  assert.equal(seenOptions[0].headers["Accept-Encoding"], "identity");
  assert.equal(seenOptions[0].headers["User-Agent"], "teamclu-release-gate/1");
  assert.equal(errors.some((e) => e.kind === "upstream-status" && e.statusCode === 502 && e.attempt === 1), true);
  assert.equal(audit.length, 1);

  mode = "tampered";
  const callsBeforeTamper = upstreamCalls;
  await assert.rejects(exec("curl", [...args, info.public_feed]));
  assert.equal(upstreamCalls, callsBeforeTamper + 1, "tampered manifest must not retry");
  assert.equal(errors.some((e) => e.kind === "candidate-sha256-mismatch"), true);
});

test("prefetched mode serves verified candidate manifest and installer immediately with audit records", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-candidate-proxy-prefetch-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const proxyDir = fs.mkdirSync(path.join(temp, "proxy"), { recursive: true });
  const openssl = process.env.OPENSSL || "openssl";
  const proxyCertificate = certificates(proxyDir, openssl);
  const proxyCa = path.join(proxyDir, "ca.pem");

  const asset = Buffer.from("Prefetched installer fixture");
  const assetHash = digest(asset);
  const version = "0.4.1-beta.146";
  const assetPath = `/beta/v${version}/sha256-${assetHash}/TeamClu_${version}_x64-setup.exe`;
  const manifest = Buffer.from(JSON.stringify({
    version, platforms: { "windows-x86_64": { url: cdn + assetPath } },
  }));
  const manifestHash = digest(manifest);
  const manifestPath = `/beta/candidates/sha256-${manifestHash}/latest.json`;
  const installerFile = path.join(temp, "prefetched-installer.exe");
  fs.writeFileSync(installerFile, asset);

  const audit = [];
  const info = {
    version, public_feed: cdn + "/beta/latest.json", candidate_url: cdn + manifestPath,
    candidate_sha256: manifestHash, installer_url: cdn + assetPath, installer_sha256: assetHash,
  };
  let liveCalls = 0;
  const proxy = await startProxy(
    info,
    proxyCertificate,
    (record) => audit.push(record),
    () => { liveCalls += 1; throw new Error("should not hit live upstream when prefetched"); },
    () => {},
    0,
    { manifestBuffer: manifest, installerPath: installerFile },
  );
  t.after(async () => {
    for (const server of [proxy.proxy, proxy.tlsServer]) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const args = ["--fail", "--silent", "--show-error", "--max-time", "8",
    ...(process.platform === "win32" ? ["--ssl-no-revoke"] : []),
    "--noproxy", "", "--proxy", proxy.url, "--user-agent", "teamclu-updater/test",
    "--cacert", proxyCa];

  const servedManifest = await exec("curl", [...args, info.public_feed]);
  const installerUrl = JSON.parse(servedManifest.stdout).platforms["windows-x86_64"].url;
  const servedAsset = await exec("curl", [...args, installerUrl]);
  assert.equal(servedAsset.stdout, asset.toString());
  assert.equal(liveCalls, 0);
  assert.deepEqual(audit.map(({ kind, sha256 }) => [kind, sha256]),
    [["candidate-manifest", manifestHash], ["candidate-installer", assetHash]]);
});
