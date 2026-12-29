import { test } from "node:test";
import assert from "node:assert/strict";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";
import type { ReleaseManifest } from "../../src/lib/repository-contract.js";

const appId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const releaseId = "00000000-0000-4000-8000-000000000003";
const fence = { appId, environmentId, operationId: "o", attemptId: "t", generation: "9007199254740993", token: "token" };
const source = { appId, appEnvironmentId: environmentId, branch: "main", bindingRevision: "42",
  repositoryId: "gitea:git.example.org:11", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
const digest = "sha256:" + "d".repeat(64);
const manifest: ReleaseManifest = { source, buildInputDigest: digest, declarationDigest: digest, migrationDigest: digest,
  artifact: { kind: "zip", locator: `oss://stage/app-releases/${appId}/${releaseId}/${"a".repeat(64)}/code.zip`, digest, versionId: "v1", crc64: "18446744073709551615", size: 100 }, configKeys: ["Z", "A"] };

function setup() {
  const calls: any[] = [];
  const ops = environmentOperations({ rpc: async (name, args) => {
    calls.push({ name, ...args });
    return { data: name === "begin_environment_release" ? fence : { releaseId }, error: null };
  } }, "user", { appId, environmentId, mode: "active" });
  return { calls, ops };
}

test("pins trusted source on begin and sends a canonical manifest on concurrent retries", async () => {
  const { calls, ops } = setup();
  await ops.beginEnvironmentOperation("deploy", "revision", "key", { token: fence.token, attemptId: fence.attemptId,
    revision: "abc", gitCommitSha: source.commitSha, sourcePin: source });
  assert.deepEqual(calls[0].p_input.sourcePin, source);
  const receipts = await Promise.all([ops.sealRelease(fence, manifest, null),
    ops.sealRelease(fence, { ...manifest, configKeys: ["A", "Z"] }, null)]);
  assert.deepEqual(receipts, [{ releaseId }, { releaseId }]);
  assert.deepEqual(calls[1], { name: "seal_release", p_user: "user", p_app: appId, p_environment: environmentId,
    p_fence: fence, p_manifest: { ...manifest, configKeys: ["A", "Z"] }, p_config_revision: null });
  assert.deepEqual(calls[2], calls[1]);
  assert.deepEqual(manifest.configKeys, ["Z", "A"]);
});

test("rejects foreign fences, unsigned inputs, secrets, mutable references and unbound image digests", async () => {
  const { calls, ops } = setup();
  await assert.rejects(ops.sealRelease({ ...fence, environmentId: appId }, manifest, null), { statusCode: 409 });
  for (const patch of [
    ...[{versionId: "null"}, {versionId: ""}, {crc64: "18446744073709551616"}, {crc64: 123},
      {size: 0}, {size: 1.1}, {extra: "unsafe"}].map(fields => ({artifact: {...manifest.artifact, ...fields}})),
    { source: { ...source, appId: environmentId } }, { migrationDigest: "" }, { buildInputDigest: "latest" },
    { configKeys: ["A=value"] }, { configKeys: ["A", "A"] }, { config: { A: "value" } },
    { artifact: { ...manifest.artifact, locator: "sealed/key?signature=secret" } },
    { artifact: { ...manifest.artifact, kind: "container", locator: "registry/name:latest" } },
    { artifact: { ...manifest.artifact, kind: "container", locator: "registry/name@sha256:" + "a".repeat(64) } },
  ]) await assert.rejects(ops.sealRelease(fence, { ...manifest, ...patch } as ReleaseManifest, null), { statusCode: 400 });
  assert.equal(calls.length, 0);
  await ops.sealRelease(fence, { ...manifest, artifact: { kind: "container", locator: "registry/name@" + digest, digest } }, releaseId);
  assert.equal(calls[0].p_config_revision, releaseId);
});

test("source repository ID requires a known forge and a positive canonical numeric ID", async () => {
  const { calls, ops } = setup();
  for (const repositoryId of ["github:0", "github:01", "gitea::1", "gitea:host/path:1", "unknown:1"]) {
    await assert.rejects(ops.sealRelease(fence, { ...manifest, source: { ...source, repositoryId } }, null),
      { statusCode: 400 });
  }
  assert.equal(calls.length, 0);
  for (const repositoryId of ["github:1", "gitea:git.example.org:3000:42"]) {
    await ops.sealRelease(fence, { ...manifest, source: { ...source, repositoryId } }, null);
  }
  assert.equal(calls.length, 2);
});
