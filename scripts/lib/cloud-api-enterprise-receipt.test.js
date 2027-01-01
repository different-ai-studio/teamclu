const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const publisher = path.join(__dirname, "../../.github/scripts/publish-cloud-api-enterprise.sh");
const sourceCommit = "1".repeat(40);
const workflowCommit = "2".repeat(40);
const enterprise = "teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com";
const repository = "teamclu/teamclu-prod-cloud-api";
const sha256 = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

function runPublisher(t, { operation = "verify", fault = "", requestedSourceCommit = "" } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), "cloud-api-enterprise-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const receipt = path.join(work, "receipt.json");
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
  // Substitute only the registry client. The publisher still hashes, validates and writes the actual receipt.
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
if (!onEnterprise && f.fault === 'source-gone') process.exit(4);
if (onEnterprise && f.fault === 'auth') {
  console.error('authentication required');
  process.exit(4);
}
if (onEnterprise && ['missing', 'after-copy'].includes(f.fault) && ref.includes(':sha256-') && !fs.existsSync(f.copies)) {
  console.error('manifest unknown');
  process.exit(4);
}
if (onEnterprise && f.fault === 'tag' && ref.includes(':sha256-')) process.stdout.write(f.badManifest);
else if (onEnterprise && ['digest', 'after-copy'].includes(f.fault) && ref.includes('@sha256:')) process.stdout.write(f.badManifest);
else if (args.includes('--config')) process.stdout.write(onEnterprise && f.fault === 'config' ? '{}' : f.config);
else process.stdout.write(f.manifest);
`, { mode: 0o700 });
  const result = spawnSync("bash", [publisher, digest, authfile, receipt, operation, requestedSourceCommit], {
    env: { ...process.env, PATH: `${work}${path.delimiter}${process.env.PATH}`, TEST_REGISTRY_FIXTURE: fixture,
      GITHUB_SHA: workflowCommit, GITHUB_RUN_ID: "12345", GITHUB_RUN_ATTEMPT: "2", GITHUB_STEP_SUMMARY: "" },
    encoding: "utf8",
  });
  return { ...result, digest, configDigest: sha256(config), copied: existsSync(copies), receipt: existsSync(receipt) && JSON.parse(readFileSync(receipt, "utf8")) };
}

test("refreshes a rollback receipt from Enterprise when the Personal source is gone", (t) => {
  const result = runPublisher(t, { fault: "source-gone" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.copied, false);
  assert.deepEqual(result.receipt, {
    schema_version: 1,
    service: "cloud-api",
    source_commit: sourceCommit,
    image_ref: `teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/${repository}@${result.digest}`,
    digest: result.digest,
    config_digest: result.configDigest,
    platform: "linux/amd64",
    verification_run: "https://github.com/different-ai-studio/teamclu/actions/runs/12345",
    verification_run_attempt: 2,
    workflow_commit: workflowCommit,
  });
});

test("publishes a missing image and emits a receipt only after Enterprise readback", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "missing", requestedSourceCommit: sourceCommit });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.copied, true);
  assert.equal(result.receipt.digest, result.digest);
});

for (const fault of ["auth", "tag", "digest", "config", "platform", "missing"]) {
  test(`read-only verification refuses ${fault} without a receipt or upload`, (t) => {
    const result = runPublisher(t, { fault });
    assert.notEqual(result.status, 0);
    assert.equal(result.receipt, false);
    assert.equal(result.copied, false);
  });
}

test("rejects a Personal build artifact with a mismatched OCI source commit before upload", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "missing", requestedSourceCommit: workflowCommit });
  assert.notEqual(result.status, 0);
  assert.equal(result.receipt, false);
  assert.equal(result.copied, false);
});


test("refuses an existing different Enterprise tag without overwriting it", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "tag" });
  assert.notEqual(result.status, 0);
  assert.equal(result.receipt, false);
  assert.equal(result.copied, false);
});

test("does not emit a receipt when copy succeeds but Enterprise readback differs", (t) => {
  const result = runPublisher(t, { operation: "copy", fault: "after-copy" });
  assert.notEqual(result.status, 0);
  assert.equal(result.receipt, false);
  assert.equal(result.copied, true);
});
