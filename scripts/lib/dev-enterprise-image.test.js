"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");

const publisher = path.join(__dirname, "../../.github/scripts/verify-dev-enterprise-image.sh");
const source = "2".repeat(40);
const revision = "3".repeat(40);
const sha256 = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");

function verify(t, fault) {
  const temp = mkdtempSync(path.join(tmpdir(), "teamclu-dev-verify-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const metadata = path.join(temp, "image.json");
  const config = JSON.stringify({
    os: "linux", architecture: fault === "arm" ? "arm64" : "amd64",
    config: { Labels: { "org.opencontainers.image.revision": revision } },
  });
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: sha256(config) }, layers: [] });
  const digest = sha256(manifest);
  const marker = path.join(temp, "copied");
  writeFileSync(path.join(temp, "skopeo"), "#!" + process.execPath + "\n" + [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const ref = args.at(-1);",
    "if (args[0] === 'copy') { fs.writeFileSync(process.env.TEST_COPY_MARKER, ref); process.exit(0); }",
    "if (ref.includes(':sha256-') && !fs.existsSync(process.env.TEST_COPY_MARKER)) {",
    "  if (process.env.TEST_FAULT === 'conflict') { process.stdout.write('{}'); process.exit(0); }",
    "  console.error(process.env.TEST_FAULT === 'auth' ? 'authentication required' : 'manifest unknown');",
    "  process.exit(1);",
    "}",
    "process.stdout.write(args.includes('--config') ? process.env.TEST_CONFIG : process.env.TEST_MANIFEST);",
  ].join("\n"), { mode: 0o700 });
  const result = spawnSync("bash", [
    publisher, "cloud-api", "dev-app-fc-" + revision, digest,
    fault === "revision" ? source : revision, path.join(temp, "auth.json"), metadata,
  ], {
    encoding: "utf8",
    env: { ...process.env, PATH: temp + path.delimiter + process.env.PATH,
      TEST_MANIFEST: manifest, TEST_CONFIG: config, TEST_FAULT: fault || "",
      TEST_COPY_MARKER: marker, GITHUB_SHA: source, GITHUB_RUN_ID: "1234", GITHUB_STEP_SUMMARY: "" },
  });
  return { ...result, digest, copied: existsSync(marker),
    metadata: existsSync(metadata) && JSON.parse(readFileSync(metadata, "utf8")) };
}

test("writes the exact Dev release fields after canonical tag and registry checks", (t) => {
  const result = verify(t);
  const image = "teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/teamclu/teamclu-dev-cloud-api";
  assert.equal(result.status, 0, result.stderr);
  assert(result.copied);
  assert.deepEqual(result.metadata, {
    source_commit: source,
    image,
    digest: result.digest,
    image_ref: image + "@" + result.digest,
    platform: "linux/amd64",
    build_run: "https://github.com/different-ai-studio/teamclu/actions/runs/1234",
  });
});

for (const fault of ["auth", "conflict", "arm", "revision"]) {
  test("does not copy or produce Dev release metadata on " + fault, (t) => {
    const result = verify(t, fault);
    assert.notEqual(result.status, 0);
    assert.equal(result.copied, false);
    assert.equal(result.metadata, false);
  });
}
