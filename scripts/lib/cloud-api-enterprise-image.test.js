const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const publisher = path.join(__dirname, "../../.github/scripts/publish-enterprise-image.sh");
const sourceCommit = "1".repeat(40);
const differentCommit = "2".repeat(40);
const enterprise = "teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com";
const repository = "teamclu/teamclu-prod-cloud-api";
const sha256 = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

function runPublisher(t, { operation = "verify", fault = "", requestedSourceCommit = "", service = "cloud-api", sourceTag = "" } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), "cloud-api-enterprise-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const metadata = path.join(work, "image.json");
  const copies = path.join(work, "copies");
  const authfile = path.join(work, "auth.json");
  writeFileSync(authfile, "{}");
  const config = JSON.stringify({
    os: "linux",
    architecture: fault === "platform" ? "arm64" : "amd64",
    config: { Labels: { "org.opencontainers.image.revision": sourceCommit } },
  });
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: sha256(config) }, layers: [] });
  const digest = sha256(manifest);
  const badManifest = JSON.stringify({ schemaVersion: 2, config: { digest: sha256(config) }, layers: [{ digest: "unrelated" }] });
  const fixture = path.join(work, "fixture.json");
  writeFileSync(fixture, JSON.stringify({ fault, copies, config, manifest, badManifest, enterprise }));
  // Substitute only the registry client. The publisher still hashes, validates and writes the actual metadata.
  writeFileSync(path.join(work, "skopeo"), `#!${process.execPath}
const fs = require('node:fs');
const f = JSON.parse(fs.readFileSync(process.env.TEST_REGISTRY_FIXTURE));
const args = process.argv.slice(2);
const ref = args.at(-1);
const onEnterprise = ref.startsWith('docker://' + f.enterprise + '/');
if (args[0] === 'copy') {
  fs.appendFileSync(f.copies, ref + '\\n');
  process.exit(0);
}
if (!onEnterprise && ['source-gone', 'enterprise-only'].includes(f.fault)) process.exit(4);
if (onEnterprise && f.fault === 'auth') {
  console.error('authentication required');
  process.exit(4);
}
if (onEnterprise && ['missing', 'after-copy'].includes(f.fault) && ref.includes(':sha256-') && !fs.existsSync(f.copies)) {
  console.error('manifest unknown');
  process.exit(4);
}
if (onEnterprise && f.fault === 'tag' && ref.includes(':sha256-')) process.stdout.write(f.badManifest);
else if (onEnterprise && f.fault === 'commit-tag' && /:[a-f0-9]{40}$/.test(ref)) process.stdout.write(f.badManifest);
else if (onEnterprise && ['digest', 'after-copy'].includes(f.fault) && ref.includes('@sha256:')) process.stdout.write(f.badManifest);
else if (args.includes('--config')) process.stdout.write(onEnterprise && f.fault === 'config' ? '{}' : f.config);
else process.stdout.write(f.manifest);
`, { mode: 0o700 });
  const result = spawnSync("bash", [publisher, digest, authfile, metadata, operation, requestedSourceCommit, service, sourceTag || requestedSourceCommit], {
    env: { ...process.env, PATH: `${work}${path.delimiter}${process.env.PATH}`, TEST_REGISTRY_FIXTURE: fixture,
      GITHUB_RUN_ID: "12345", GITHUB_RUN_ATTEMPT: "2", GITHUB_STEP_SUMMARY: "" },
    encoding: "utf8",
  });
  return { ...result, digest, configDigest: sha256(config), copied: existsSync(copies), metadata: existsSync(metadata) && JSON.parse(readFileSync(metadata, "utf8")) };
}

test("refreshes rollback metadata from Enterprise when the Personal source is gone", (t) => {
  const result = runPublisher(t, { fault: "source-gone" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.copied, false);
  assert.deepEqual(result.metadata, {
    source_commit: sourceCommit,
    image: `teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/${repository}`,
    image_ref: `teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/${repository}@${result.digest}`,
    digest: result.digest,
    config_digest: result.configDigest,
    platform: "linux/amd64",
    verification_run: "https://github.com/different-ai-studio/teamclu/actions/runs/12345",
  });
});

test("publishes a missing image and emits metadata only after Enterprise readback", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "missing", requestedSourceCommit: sourceCommit });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.copied, true);
  assert.equal(result.metadata.digest, result.digest);
});

for (const fault of ["auth", "tag", "digest", "config", "platform", "missing"]) {
  test(`read-only verification refuses ${fault} without metadata or upload`, (t) => {
    const result = runPublisher(t, { fault });
    assert.notEqual(result.status, 0);
    assert.equal(result.metadata, false);
    assert.equal(result.copied, false);
  });
}

test("rejects a Personal build artifact with a mismatched OCI source commit before upload", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "missing", requestedSourceCommit: differentCommit });
  assert.notEqual(result.status, 0);
  assert.equal(result.metadata, false);
  assert.equal(result.copied, false);
});


test("refuses an existing different Enterprise tag without overwriting it", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "tag" });
  assert.notEqual(result.status, 0);
  assert.equal(result.metadata, false);
  assert.equal(result.copied, false);
});

test("does not emit metadata when copy succeeds but Enterprise readback differs", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "after-copy" });
  assert.notEqual(result.status, 0);
  assert.equal(result.metadata, false);
  assert.equal(result.copied, true);
});


test("finalizes an Enterprise commit build without a Personal image", (t) => {
  const result = runPublisher(t, { operation: "promote", fault: "enterprise-only", requestedSourceCommit: sourceCommit });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.metadata.digest, result.digest);
  assert.equal(result.metadata.source_commit, sourceCommit);
  assert.equal(result.metadata.build_run, result.metadata.verification_run);
});


test("refuses direct build metadata when the Enterprise commit tag resolves elsewhere", (t) => {
  const result = runPublisher(t, { operation: "promote", fault: "commit-tag", requestedSourceCommit: sourceCommit });
  assert.notEqual(result.status, 0);
  assert.equal(result.metadata, false);
  assert.equal(result.copied, false);
});

test("uses the immutable run-attempt tag for DB migration builds", (t) => {
  const valid = runPublisher(t, { operation: "promote", service: "db-migrate", requestedSourceCommit: sourceCommit, sourceTag: sourceCommit + "-12345-2" });
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.metadata.image_ref, /teamclu-prod-db-migrate@sha256:/);
  assert.deepEqual(Object.keys(valid.metadata).sort(), ["build_run", "digest", "image", "image_ref", "platform", "source_commit"]);
  const stale = runPublisher(t, { operation: "promote", service: "db-migrate", requestedSourceCommit: sourceCommit, sourceTag: sourceCommit + "-12345-1" });
  assert.notEqual(stale.status, 0);
  assert.equal(stale.metadata, false);
});
